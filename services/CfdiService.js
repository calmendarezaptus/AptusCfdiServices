import PrebillApiClient from '../core/PrebillApiClient.js';

// CFDI con el proveedor `aptus` de ReportesSandbox (que llama a la API v2 de facturación, hoy solo en
// modo prueba). Esta función NUNCA recibe ni guarda credenciales del PAC: solo manda IDs, `confirmar`
// y el motivo de cancelación. Timbrar, complementar y cancelar exigen `confirmar: true`.
export class CfdiError extends Error {
    constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, { stage: 'validation', outcome_unknown: false }, extra); }
}

const orgId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const booksId = value => typeof value === 'string' && /^\d{1,25}$/.test(value);
const localId = value => typeof value === 'string' && /^\d{1,12}$/.test(value);
const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const MOTIVOS = ['01', '02', '03', '04'];
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

function confirmado(body) {
    if (!isObject(body) || body.confirmar !== true) throw new CfdiError('Falta confirmar la operación (confirmar: true).');
}

// Moneda y tipo de cambio (fase 2; USD y EUR desde la fase 3). `moneda` solo en facturas; en complementos
// solo la fuente del TC. Se manda en minúsculas, como en la fase 2.
export const MONEDAS_CFDI = ['factura', 'mxn', 'usd', 'eur'];
export const FUENTES_TC = ['books', 'banxico', 'manual'];
const TC = /^\d{1,6}(\.\d{1,6})?$/;
export function validateMonedaTc(src = {}, { conMoneda = true } = {}) {
    const out = {};
    if (src.moneda !== undefined && src.moneda !== '') {
        if (!conMoneda) throw new CfdiError('En un complemento no se elige la moneda.');
        const moneda = typeof src.moneda === 'string' ? src.moneda.toLowerCase() : null;
        if (!MONEDAS_CFDI.includes(moneda)) throw new CfdiError('moneda debe ser factura, MXN, USD o EUR.');
        out.moneda = moneda;
    }
    if (src.tc_fuente !== undefined && src.tc_fuente !== '') {
        if (!FUENTES_TC.includes(src.tc_fuente)) throw new CfdiError('tc_fuente debe ser books, banxico o manual.');
        out.tc_fuente = src.tc_fuente;
    }
    const tc = typeof src.tipo_cambio === 'number' ? String(src.tipo_cambio) : src.tipo_cambio;
    if (tc !== undefined && tc !== '' && tc !== null) {
        if (out.tc_fuente !== 'manual') throw new CfdiError('El tipo de cambio solo se escribe con la fuente manual.');
        if (typeof tc !== 'string' || !TC.test(tc) || Number(tc) <= 0) throw new CfdiError('Tipo de cambio inválido: mayor que 0 y hasta 6 decimales.');
        out.tipo_cambio = Number(tc);
    } else if (out.tc_fuente === 'manual') throw new CfdiError('Escribe el tipo de cambio manual.');
    return out;
}

// Receptor (fase 3): ausente = el de omisión del cliente; "principal" o null = el cliente padre; un número =
// una razón social hija.
const RAZON_ID = /^\d{1,9}$/;
export function validateReceptor(src = {}) {
    if (!('receptor_id' in src) || src.receptor_id === undefined || src.receptor_id === '') return {};
    const v = src.receptor_id;
    if (v === null || v === 'principal') return { receptor_id: v };
    const s = typeof v === 'number' ? String(v) : v;
    if (typeof s !== 'string' || !RAZON_ID.test(s) || Number(s) < 1) throw new CfdiError('receptor_id debe ser "principal" o el id de una razón social.');
    return { receptor_id: Number(s) };
}
// Concepto único (ReportesSandbox): la clave de un concepto (honorarios, gastos…) o 1 = un solo concepto;
// '' o 0 = detallado; ausente = lo que sugiera el servidor.
export function validateConceptoUnico(src = {}) {
    const v = src.concepto_unico;
    if (v === undefined || v === null) return {};
    if (v === true || v === 1 || v === '1' || v === 'true') return { concepto_unico: 1 };
    if (v === '' || v === false || v === 0 || v === '0' || v === 'false') return { concepto_unico: '' };
    // También el nombre de un concepto (honorarios, gastos…), como lo acepta hoy ReportesSandbox.
    if (typeof v === 'string' && /^[a-z][a-z_]{0,39}$/.test(v)) return { concepto_unico: v };
    throw new CfdiError('concepto_unico debe ser la clave de un concepto, 1 (un solo concepto) o vacío (detallado).');
}
// Datos fiscales que el usuario cambia al timbrar (ReportesSandbox valida el catálogo y las combinaciones).
// Vacíos u omitidos = los de siempre.
// tipo_receptor cambia el receptor: con nacional van rfc y cp; con extranjero, residencia_fiscal y num_reg_id_trib.
const FISCALES = {
    metodo_pago: /^(PUE|PPD)$/, forma_pago: /^\d{2}$/, uso_cfdi: /^[A-Z]{1,2}\d{2}$/, regimen_fiscal: /^\d{3}$/,
    tipo_receptor: /^(nacional|extranjero|publico_general)$/, rfc: /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/, cp: /^\d{5}$/,
    residencia_fiscal: /^[A-Z]{3}$/, num_reg_id_trib: /^[^\x00-\x1f]{1,40}$/,
};
const TAL_CUAL = ['tipo_receptor', 'num_reg_id_trib'];
export function validateFiscales(src = {}) {
    const out = {};
    for (const [k, re] of Object.entries(FISCALES)) {
        const v = src[k];
        if (v === undefined || v === null || v === '') continue;
        const s = typeof v !== 'string' ? v : TAL_CUAL.includes(k) ? v.trim() : v.trim().toUpperCase();
        if (typeof s !== 'string' || !re.test(s)) throw new CfdiError(`${k} inválido.`);
        out[k] = s;
    }
    return out;
}
// Opciones comunes de una vista previa o un timbrado: receptor, moneda, tipo de cambio, concepto único y datos fiscales.
export function validateOpciones(src = {}, { conMoneda = true, conReceptor = true } = {}) {
    return { ...(conReceptor ? validateReceptor(src) : {}), ...validateMonedaTc(src, { conMoneda }), ...validateConceptoUnico(src), ...(conMoneda ? validateFiscales(src) : {}) };
}

const SOLICITUD = /^[\w-]{8,64}$/;
function solicitudId(src) {
    if (src.solicitud_id === undefined || src.solicitud_id === null || src.solicitud_id === '') return {};
    if (typeof src.solicitud_id !== 'string' || !SOLICITUD.test(src.solicitud_id)) throw new CfdiError('solicitud_id inválido.');
    return { solicitud_id: src.solicitud_id };
}
const invoiceId = v => {
    const id = typeof v === 'number' ? String(v) : v;
    if (!booksId(id)) throw new CfdiError('invoice_id debe ser el ID de la factura en Books.');
    return id;
};
const dosDecimales = n => typeof n === 'number' && Number.isFinite(n) && Number(n.toFixed(2)) === n;

// División de una factura: `partes` por conceptos ({lineas}) o por importe ({importe} con IVA), o
// `agrupar: "concepto"`. Todas las partes del mismo tipo.
export const MAX_PARTES = 20;
export function validateDivision(src = {}) {
    if (!isObject(src)) throw new CfdiError('Cuerpo inválido.');
    const out = { invoice_id: invoiceId(src.invoice_id), ...solicitudId(src) };
    const tienePartes = src.partes !== undefined && src.partes !== null;
    if (src.agrupar !== undefined && src.agrupar !== null) {
        if (tienePartes) throw new CfdiError('Usa partes o agrupar, no los dos.');
        if (src.agrupar !== 'concepto') throw new CfdiError('agrupar solo acepta "concepto".');
        out.agrupar = 'concepto';
        return out;
    }
    if (!Array.isArray(src.partes) || src.partes.length < 1 || src.partes.length > MAX_PARTES) throw new CfdiError(`Indica de 1 a ${MAX_PARTES} partes.`);
    let tipo = null;
    out.partes = src.partes.map((p, i) => {
        if (!isObject(p)) throw new CfdiError(`Parte ${i + 1} inválida.`);
        const conLineas = p.lineas !== undefined, conImporte = p.importe !== undefined;
        if (conLineas === conImporte) throw new CfdiError(`Parte ${i + 1}: indica lineas o importe (uno de los dos).`);
        const t = conLineas ? 'lineas' : 'importe';
        if (tipo && tipo !== t) throw new CfdiError('Todas las partes deben ser por conceptos o todas por importe.');
        tipo = t;
        const parte = conLineas
            ? (() => {
                if (!Array.isArray(p.lineas) || p.lineas.length < 1 || p.lineas.length > 500 || !p.lineas.every(l => booksId(typeof l === 'number' ? String(l) : l))) throw new CfdiError(`Parte ${i + 1}: lineas debe ser una lista de IDs de línea.`);
                return { lineas: p.lineas.map(String) };
            })()
            : (() => {
                const imp = typeof p.importe === 'string' && /^\d{1,12}(\.\d{1,2})?$/.test(p.importe) ? Number(p.importe) : p.importe;
                if (!dosDecimales(imp) || imp < 0.01) throw new CfdiError(`Parte ${i + 1}: importe mayor o igual a 0.01 y con 2 decimales.`);
                return { importe: imp };
            })();
        return { ...parte, ...validateReceptor(p) };
    });
    return out;
}

// Agrupado: de 2 a 50 facturas, sin repetir, en un CFDI.
export const MAX_AGRUPADAS = 50;
export function validateAgrupado(src = {}) {
    if (!isObject(src)) throw new CfdiError('Cuerpo inválido.');
    if (!Array.isArray(src.invoice_ids) || src.invoice_ids.length < 2 || src.invoice_ids.length > MAX_AGRUPADAS) throw new CfdiError(`Elige de 2 a ${MAX_AGRUPADAS} facturas para agrupar.`);
    const ids = src.invoice_ids.map(invoiceId);
    if (new Set(ids).size !== ids.length) throw new CfdiError('Hay facturas repetidas.');
    const out = { invoice_ids: ids, ...solicitudId(src) };
    if (src.consolidar !== undefined && src.consolidar !== null) {
        if (typeof src.consolidar !== 'boolean') throw new CfdiError('consolidar debe ser verdadero o falso.');
        out.consolidar = src.consolidar;
    }
    return out;
}

function conConfirmarTc(body, out) {
    if (body.confirmar_tipo_cambio === true) out.confirmar_tipo_cambio = true;
    return out;
}

// Timbrar: una factura completa, dividida (partes / agrupar) o varias agrupadas (agrupado).
export function validateTimbrar(body) {
    confirmado(body);
    const opciones = validateOpciones(body);
    if (body.agrupado !== undefined) {
        if (body.invoice_id !== undefined || body.partes !== undefined || body.agrupar !== undefined) throw new CfdiError('Con agrupado no van invoice_id, partes ni agrupar.');
        return conConfirmarTc(body, { agrupado: validateAgrupado(body.agrupado), ...opciones, confirmar: true });
    }
    if (body.partes !== undefined || body.agrupar !== undefined) {
        return conConfirmarTc(body, { ...validateDivision(body), ...opciones, confirmar: true });
    }
    return conConfirmarTc(body, { invoice_id: invoiceId(body.invoice_id), confirmar: true, ...opciones });
}

// Reparto manual de un pago entre los CFDI de sus facturas.
function validateDocumentos(src) {
    if (src.documentos === undefined || src.documentos === null) return {};
    if (!Array.isArray(src.documentos) || src.documentos.length < 1 || src.documentos.length > 200) throw new CfdiError('documentos debe ser una lista de {cfdi_id, importe}.');
    const vistos = new Set();
    return { documentos: src.documentos.map((d, i) => {
        const id = isObject(d) ? (typeof d.cfdi_id === 'string' ? Number(d.cfdi_id) : d.cfdi_id) : null;
        if (!Number.isInteger(id) || id < 1) throw new CfdiError(`Documento ${i + 1}: cfdi_id inválido.`);
        if (vistos.has(id)) throw new CfdiError(`Documento ${i + 1}: el CFDI está repetido.`);
        vistos.add(id);
        if (!dosDecimales(d.importe) || d.importe < 0.01) throw new CfdiError(`Documento ${i + 1}: importe mayor o igual a 0.01 y con 2 decimales.`);
        return { cfdi_id: id, importe: d.importe };
    }) };
}
export function validatePrepararComplemento(src = {}) {
    if (!isObject(src)) throw new CfdiError('Cuerpo inválido.');
    return { ...validateMonedaTc(src, { conMoneda: false }), ...validateDocumentos(src) };
}

export function validateComplemento(body) {
    confirmado(body);
    const id = typeof body.payment_id === 'number' ? String(body.payment_id) : body.payment_id;
    if (!booksId(id)) throw new CfdiError('payment_id debe ser el ID del pago en Books.');
    return conConfirmarTc(body, { payment_id: id, confirmar: true, ...validateMonedaTc(body, { conMoneda: false }), ...validateDocumentos(body) });
}

// Sustituto de un CFDI (relación 04): mismo receptor, moneda y TC del anterior salvo que se cambien.
export function validateSustituir(body) {
    confirmado(body);
    return conConfirmarTc(body, { confirmar: true, ...validateOpciones(body) });
}

export function validateCancelar(body) {
    confirmado(body);
    if (!MOTIVOS.includes(body.motivo)) throw new CfdiError('motivo debe ser 01, 02, 03 o 04.');
    const payload = { motivo: body.motivo, confirmar: true };
    if (body.motivo === '01') {
        if (typeof body.sustituto !== 'string' || !UUID.test(body.sustituto.trim())) throw new CfdiError('Con el motivo 01 indica el UUID del CFDI que sustituye al cancelado.');
        payload.sustituto = body.sustituto.trim().toUpperCase();
    } else if (body.sustituto !== undefined && body.sustituto !== null && body.sustituto !== '') {
        throw new CfdiError('El UUID sustituto solo aplica con el motivo 01.');
    }
    return payload;
}

// Filtros de la lista GET /cfdi (los demás no se reenvían).
const FILTROS = {
    origen: v => ['aptus', 'interno', 'creator'].includes(v), // creator: importados de la app de Creator (proveedor hibrido)
    tipo: v => ['I', 'E', 'P'].includes(v),
    estado: v => v.split(',').every(e => ['timbrando', 'vigente', 'cancelacion_en_proceso', 'cancelado', 'error'].includes(e)),
    invoice_id: booksId, payment_id: booksId,
    invoice_number: v => /^[\w-]{1,40}$/.test(v),
};
export function validateLista(query = {}) {
    const params = {};
    for (const [k, ok] of Object.entries(FILTROS)) {
        const v = query[k];
        if (v === undefined || v === '') continue;
        if (typeof v !== 'string' || !ok(v)) throw new CfdiError(`Filtro inválido: ${k}.`);
        params[k] = v;
    }
    return params;
}

// Un 202 de timbrado trae el CFDI creado: `cfdi_id` (completa, agrupado, sustituto, complemento) o
// `cfdi_ids` (división) o `complementos[].cfdi_id` (complementos por receptor).
const enteros = l => Array.isArray(l) && l.length > 0 && l.every(Number.isInteger);
export const conTrabajo = d => isObject(d) && (Number.isInteger(d.cfdi_id) || enteros(d.cfdi_ids)
    || (Array.isArray(d.complementos) && enteros(d.complementos.map(c => c?.cfdi_id))));
const unexpected = what => new CfdiError(`El servicio de Aptus devolvió ${what} con formato inesperado.`, 502, { stage: 'response', outcome_unknown: true });

export default class CfdiService {
    constructor(organizationId, { api = null, req = null } = {}) {
        if (!orgId(organizationId)) throw new CfdiError('Organización inválida.');
        this.api = api ?? new PrebillApiClient(organizationId, { req });
    }

    // ── Lecturas ──
    async proveedor() { return this.api.request('get', '/cfdi/proveedor', { stage: 'cfdi_proveedor' }); }
    async catalogosFiscales() { return this.api.request('get', '/cfdi/catalogos-fiscales', { stage: 'cfdi_catalogos_fiscales' }); }
    async pendientes(query = {}) {
        const params = query.todas === '1' ? { todas: '1' } : {};
        return this.api.request('get', '/cfdi/pendientes', { params, stage: 'cfdi_pendientes', timeout: 25000 });
    }
    async lista(query) { return this.api.request('get', '/cfdi', { params: validateLista(query), stage: 'cfdi_lista' }); }
    async get(id, query = {}) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        return this.api.request('get', '/cfdi/' + id, { params: query.solicitud === '1' ? { solicitud: '1' } : {}, stage: 'cfdi_get' });
    }
    async preparar(invoiceId, query = {}) {
        if (!booksId(invoiceId)) throw new CfdiError('ID de factura inválido.');
        return this.api.request('get', '/cfdi/preparar/' + invoiceId, { params: validateOpciones(query), stage: 'cfdi_preparar', timeout: 25000 });
    }
    // Vistas previas de la fase 3 (no timbran): división de una factura y agrupado de varias.
    async prepararDivision(body = {}) {
        const data = { ...validateDivision(body), ...validateOpciones(body) };
        return this.api.request('post', '/cfdi/preparar-division', { data, stage: 'cfdi_preparar_division', timeout: 25000 });
    }
    async prepararAgrupado(body = {}) {
        const data = { ...validateAgrupado(body), ...validateOpciones(body) };
        return this.api.request('post', '/cfdi/preparar-agrupado', { data, stage: 'cfdi_preparar_agrupado', timeout: 28000 });
    }
    async vistaSustituto(id, query = {}) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        return this.api.request('get', `/cfdi/${id}/sustituir`, { params: validateOpciones(query), stage: 'cfdi_sustituir_preparar', timeout: 25000 });
    }
    // Razones sociales del cliente (padre + hijas), para elegir el receptor.
    async razonesSociales(clienteId, query = {}) {
        if (!booksId(clienteId)) throw new CfdiError('ID de cliente inválido.');
        return this.api.request('get', `/clientes/${clienteId}/razones-sociales`, { params: query.activa === '1' ? { activa: '1' } : {}, stage: 'cfdi_razones_sociales' });
    }
    async pagos() { return this.api.request('get', '/pagos-por-complementar', { stage: 'cfdi_pagos', timeout: 25000 }); }
    async prepararComplemento(paymentId, query = {}) {
        if (!booksId(paymentId)) throw new CfdiError('ID de pago inválido.');
        return this.api.request('get', '/cfdi/complemento/preparar/' + paymentId, { params: validateMonedaTc(query, { conMoneda: false }), stage: 'cfdi_complemento_preparar', timeout: 25000 });
    }
    // Con reparto manual (documentos: [{cfdi_id, importe}]); no timbra.
    async prepararComplementoManual(paymentId, body = {}) {
        if (!booksId(paymentId)) throw new CfdiError('ID de pago inválido.');
        return this.api.request('post', '/cfdi/complemento/preparar/' + paymentId, { data: validatePrepararComplemento(body), stage: 'cfdi_complemento_preparar', timeout: 25000 });
    }
    // ¿Se puede cancelar? (p. ej. una PPD con complementos vigentes no). Acepta ?motivo= y ?sustituto=.
    async cancelable(id, query = {}) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        const params = {};
        if (query.motivo) { if (!MOTIVOS.includes(query.motivo)) throw new CfdiError('motivo debe ser 01, 02, 03 o 04.'); params.motivo = query.motivo; }
        if (query.sustituto) { if (typeof query.sustituto !== 'string' || !UUID.test(query.sustituto)) throw new CfdiError('UUID sustituto inválido.'); params.sustituto = query.sustituto.toUpperCase(); }
        return this.api.request('get', `/cfdi/${id}/cancelable`, { params, stage: 'cfdi_cancelable', timeout: 25000 });
    }
    // Archivos del CFDI adjuntos en Books (ReportesSandbox ya no los guarda en disco).
    async adjuntosPendientes() { return this.api.request('get', '/cfdi/adjuntos-pendientes', { stage: 'cfdi_adjuntos_pendientes', timeout: 25000 }); }
    async adjuntos(id) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        return this.api.request('get', `/cfdi/${id}/adjuntos`, { stage: 'cfdi_adjuntos' });
    }
    async estatus(id) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        return this.api.request('get', `/cfdi/${id}/estatus`, { stage: 'cfdi_estatus', timeout: 25000 });
    }

    // ── Escrituras (ReportesSandbox → API v2 en modo prueba) ──
    async timbrar(body) {
        const data = await this.api.request('post', '/cfdi/timbrar', { data: validateTimbrar(body), stage: 'cfdi_timbrar', timeout: 25000 });
        if (!conTrabajo(data)) throw unexpected('el trabajo de timbrado');
        return data;
    }
    async complemento(body) {
        const data = await this.api.request('post', '/cfdi/complemento', { data: validateComplemento(body), stage: 'cfdi_complemento', timeout: 25000 });
        if (!conTrabajo(data)) throw unexpected('el trabajo del complemento');
        return data;
    }
    async sustituir(id, body) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        const data = await this.api.request('post', `/cfdi/${id}/sustituir`, { data: validateSustituir(body), stage: 'cfdi_sustituir', timeout: 25000 });
        if (!conTrabajo(data)) throw unexpected('el trabajo del sustituto');
        return data;
    }
    // Reintenta subir a Books los adjuntos pendientes o con error.
    async adjuntar(id, body) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        confirmado(body);
        const data = await this.api.request('post', `/cfdi/${id}/adjuntar`, { data: { confirmar: true }, stage: 'cfdi_adjuntar', timeout: 28000 });
        if (!isObject(data)) throw unexpected('los adjuntos');
        return data;
    }
    // Quita de Books los adjuntos de un CFDI de PRUEBA (ReportesSandbox responde 403 con uno real).
    async borrarAdjuntos(id, body) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        confirmado(body);
        const data = await this.api.request('delete', `/cfdi/${id}/adjuntos`, { data: { confirmar: true }, stage: 'cfdi_borrar_adjuntos', timeout: 28000 });
        if (!isObject(data)) throw unexpected('los adjuntos');
        return data;
    }
    // CFDI de prueba que el SAT no tiene: GET consulta al SAT y dice si se puede quitar; POST lo quita (confirmar: true).
    async revisarQuitarPrueba(id) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        const data = await this.api.request('get', `/cfdi/${id}/quitar-prueba`, { stage: 'cfdi_quitar_prueba_revisar', timeout: 28000 });
        if (!isObject(data)) throw unexpected('la revisión para quitar el CFDI');
        return data;
    }
    async quitarPrueba(id, body) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        confirmado(body);
        const data = await this.api.request('post', `/cfdi/${id}/quitar-prueba`, { data: { confirmar: true }, stage: 'cfdi_quitar_prueba', timeout: 28000 });
        if (!isObject(data)) throw unexpected('el CFDI quitado');
        return data;
    }
    async cancelar(id, body) {
        if (!localId(id)) throw new CfdiError('ID de CFDI inválido.');
        const data = await this.api.request('post', `/cfdi/${id}/cancelar`, { data: validateCancelar(body), stage: 'cfdi_cancelar', timeout: 28000 });
        if (!isObject(data)) throw unexpected('la cancelación');
        return data;
    }
}
