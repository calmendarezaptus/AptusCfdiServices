import axios from 'axios';
import DbConfigService from '../core/DbConfigService.js';
import { validatePago } from './RegistrarPagoService.js';
import { CfdiError, validateAgrupado, validateDivision, validateMonedaTc, validateOpciones, validatePrepararComplemento } from './CfdiService.js';

// Archivos binarios del CFDI (XML, PDF, acuse y el borrador de vista previa). No pasan por
// core/PrebillApiClient (solo acepta JSON); usan la misma conexión de cm_global_vars.
// Nunca se registra la URL ni el error de axios: llevan el token.
export const ARCHIVO_TIMEOUT = 25000;
const MAX_BYTES = 15 * 1024 * 1024;
const orgId = v => typeof v === 'string' && /^\d{1,20}$/.test(v);
const localId = v => typeof v === 'string' && /^\d{1,12}$/.test(v);
const booksId = v => typeof v === 'string' && /^\d{1,25}$/.test(v);
export const ARCHIVOS = ['xml', 'pdf', 'acuse'];

// De dónde salió el archivo en ReportesSandbox (encabezado X-Archivo-Fuente).
export const FUENTES = ['cola', 'local', 'books', 'api'];
// Vista previa de complementos: el PDF puede salir de una plantilla del despacho (p. ej. plantilla:wsComPagoPDF_VP_v40_AvaFirm).
const fuenteValida = f => FUENTES.includes(f) || /^plantilla:[\w.-]{1,80}$/.test(f);
export const FORMATOS_BORRADOR = ['pdf', 'xml'];
const formatoBorrador = f => { if (!FORMATOS_BORRADOR.includes(f)) throw new CfdiError('Formato inválido: pdf o xml.'); return f; };
// Número de parte (división) o de complemento (pago separado por receptor): 1 por omisión.
function indice(v, nombre, max) {
    if (v === undefined || v === null || v === '') return 1;
    const n = typeof v === 'string' && /^\d{1,3}$/.test(v) ? Number(v) : v;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new CfdiError(`${nombre} debe ser un número de 1 a ${max}.`);
    return n;
}
const TIPOS = { pdf: /application\/pdf/, xml: /(application|text)\/xml/ };

function errorDe(cause) {
    if (cause?.code === 'ECONNABORTED' || /timeout/i.test(cause?.message ?? '')) return new CfdiError('El archivo tardó demasiado. Vuelve a intentarlo en unos segundos.', 504, { stage: 'archivo' });
    const status = cause?.response?.status;
    let apiMessage = null;
    const extra = {};
    try {
        const json = JSON.parse(Buffer.from(cause?.response?.data ?? '').toString('utf8'));
        if (typeof json?.error === 'string') apiMessage = json.error;
        // 422 de la vista previa: bloqueantes y avisos, o el rechazo de la API (detalle).
        if (Array.isArray(json?.bloqueantes)) extra.bloqueantes = json.bloqueantes.filter(x => typeof x === 'string').slice(0, 50);
        if (Array.isArray(json?.avisos)) extra.avisos = json.avisos.filter(x => typeof x === 'string').slice(0, 50);
        const detalle = typeof json?.detalle === 'string' ? json.detalle : typeof json?.detalle?.message === 'string' ? json.detalle.message : null;
        if (detalle) extra.detalle = detalle.slice(0, 500);
        if (!apiMessage && extra.bloqueantes?.length) apiMessage = 'No se puede armar la vista previa todavía.';
    } catch { /* no era JSON */ }
    // El contrato de error solo lleva el mensaje: los bloqueantes y el detalle de la API van dentro de él.
    const completo = [apiMessage, ...(extra.bloqueantes ?? []), extra.detalle].filter(Boolean).join(' · ');
    if ([400, 404, 409, 422].includes(status) && apiMessage) return new CfdiError(completo, status, { stage: 'archivo' });
    if (status === 503) return new CfdiError(apiMessage || 'El servicio de CFDI no está disponible.', 503, { stage: 'archivo' });
    return new CfdiError('No se pudo obtener el archivo del servicio de Aptus.', 502, { stage: 'archivo', provider_status: status ?? null });
}

export default class ArchivoService {
    constructor(organizationId, { http = axios, config = null, req = null } = {}) {
        if (!orgId(organizationId)) throw new CfdiError('Organización inválida.');
        this.http = http;
        this.config = config ?? { get: async () => {
            const c = await new DbConfigService(organizationId, req).getDbConfig();
            return { endpoint: c.APTUS_MIRROR_DB_ENDPOINT, token: c.APTUS_MIRROR_DB_TOKEN };
        } };
    }

    async traer(path, params, formato, filename, { method = 'get', data } = {}) {
        let connection;
        try { connection = await this.config.get(); } catch { connection = null; }
        if (!connection?.endpoint || !connection?.token) throw new CfdiError('Faltan parámetros de conexión con el servicio de Aptus. Por favor contacte a un administrador.', 503, { stage: 'connection' });
        const url = String(connection.endpoint).replace(/\/+$/, '') + path;
        let response;
        try {
            response = await this.http.request({ method, url, params: { ...params, token: connection.token }, ...(data ? { data } : {}), timeout: ARCHIVO_TIMEOUT, responseType: 'arraybuffer', maxContentLength: MAX_BYTES });
        } catch (cause) { throw errorDe(cause); }
        const type = String(response.headers?.['content-type'] ?? '');
        if (!TIPOS[formato].test(type)) {
            // Si vino JSON en lugar del archivo, decir qué fue (su error, o solo sus claves) para poder corregirlo.
            let detalle = '';
            if (/json/i.test(type)) {
                try {
                    const j = JSON.parse(Buffer.from(response.data).toString('utf8'));
                    detalle = typeof j?.error === 'string' ? j.error : j && typeof j === 'object' ? `devolvió datos (${Object.keys(j).slice(0, 8).join(', ')}) en lugar del archivo` : '';
                } catch { /* no era JSON válido */ }
            }
            throw new CfdiError(`El servicio de Aptus devolvió un archivo inesperado${detalle ? ': ' + detalle : ''}.`, 502, { stage: 'archivo' });
        }
        const fuente = String(response.headers?.['x-archivo-fuente'] ?? '');
        return { fuente: fuenteValida(fuente) ? fuente : null, contentType: formato === 'pdf' ? 'application/pdf' : 'application/xml; charset=utf-8', filename, body: Buffer.from(response.data) };
    }

    // XML, PDF (con la leyenda de cancelación vigente, u `original=1` sin ella) o acuse (PDF o `formato=xml`).
    async cfdi(id, archivo, query = {}) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        if (!ARCHIVOS.includes(archivo)) throw new CfdiError('Archivo inválido: xml, pdf o acuse.');
        const params = {};
        if (archivo === 'pdf' && query.original === '1') params.original = '1';
        if (archivo === 'acuse' && query.formato === 'xml') params.formato = 'xml';
        const formato = archivo === 'xml' || params.formato === 'xml' ? 'xml' : 'pdf';
        const nombre = `CFDI-${id}${archivo === 'acuse' ? '-acuse' : ''}${params.original ? '-original' : ''}.${formato}`;
        return this.traer(`/cfdi/${id}/${archivo}`, params, formato, nombre);
    }

    // Vista previa (borrador sellado sin timbrar): no consume la llave ni timbra.
    async borrador(invoiceId, formato = 'pdf', opciones = {}) {
        if (!booksId(invoiceId)) throw new CfdiError('ID de factura inválido.');
        if (!['pdf', 'xml'].includes(formato)) throw new CfdiError('Formato inválido: pdf o xml.');
        const params = { ...validateOpciones(opciones), borrador: '1', ...(formato === 'xml' ? { formato: 'xml' } : {}) };
        return this.traer(`/cfdi/preparar/${invoiceId}`, params, formato, `Borrador-${invoiceId}.${formato}`);
    }

    // Vista previa de una parte de la división (cuerpo de preparar-division + borrador, parte y formato).
    async borradorDivision(body = {}, formato = 'pdf') {
        formatoBorrador(formato);
        const parte = indice(body?.parte, 'parte', 20);
        const data = { ...validateDivision(body), ...validateOpciones(body), borrador: true, parte, formato };
        return this.traer('/cfdi/preparar-division', {}, formato, `Borrador-${data.invoice_id}-parte${parte}.${formato}`, { method: 'post', data });
    }
    // Vista previa del CFDI agrupado.
    async borradorAgrupado(body = {}, formato = 'pdf') {
        formatoBorrador(formato);
        const data = { ...validateAgrupado(body), ...validateOpciones(body), borrador: true, formato };
        return this.traer('/cfdi/preparar-agrupado', {}, formato, `Borrador-agrupado.${formato}`, { method: 'post', data });
    }
    // Vista previa del complemento de un pago (complemento = cuál, si el pago se separa por receptor).
    async borradorComplemento(paymentId, formato = 'pdf', query = {}) {
        if (!booksId(paymentId)) throw new CfdiError('ID de pago inválido.');
        formatoBorrador(formato);
        const complemento = indice(query.complemento, 'complemento', 50);
        const params = { ...validateMonedaTc(query, { conMoneda: false }), borrador: '1', formato, complemento };
        return this.traer(`/cfdi/complemento/preparar/${paymentId}`, params, formato, `Borrador-complemento-${paymentId}-${complemento}.${formato}`);
    }
    // Vista previa del complemento de un pago que todavía no existe en Books (pestaña Registrar pago). No escribe.
    async borradorPago(body = {}, formato = 'pdf') {
        formatoBorrador(formato);
        const complemento = indice(body?.complemento, 'complemento', 50);
        const data = { ...validatePago(body), borrador: true, formato, complemento };
        const nombre = `Borrador-complemento-pago-nuevo-${complemento}.${formato}`;
        // Ruta propia del borrador en el servidor; si no existe, la de preparar con borrador en el cuerpo.
        try { return await this.traer('/pagos/preparar/borrador', { formato }, formato, nombre, { method: 'post', data }); }
        catch (e) { if (e?.status !== 404 && e?.provider_status !== 404) throw e; }
        return this.traer('/pagos/preparar', { borrador: '1', formato }, formato, nombre, { method: 'post', data });
    }
    // Igual, con reparto manual (documentos) en el cuerpo.
    async borradorComplementoManual(paymentId, body = {}, formato = 'pdf') {
        if (!booksId(paymentId)) throw new CfdiError('ID de pago inválido.');
        formatoBorrador(formato);
        const complemento = indice(body?.complemento, 'complemento', 50);
        const data = { ...validatePrepararComplemento(body), borrador: true, complemento, formato };
        return this.traer(`/cfdi/complemento/preparar/${paymentId}`, {}, formato, `Borrador-complemento-${paymentId}-${complemento}.${formato}`, { method: 'post', data });
    }
}
