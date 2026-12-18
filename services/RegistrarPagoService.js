import PrebillApiClient from '../core/PrebillApiClient.js';
import { usuarioActual } from '../core/pase.js';
import { CfdiError, FUENTES_TC } from './CfdiService.js';

// Registrar un pago en Books y timbrar su complemento en un solo paso. Esta función solo valida y pasa la
// solicitud a ReportesSandbox, que crea el pago en Books, timbra (modo prueba) y lleva la operación de
// principio a fin (idempotencia por clave_idempotencia, reintento y descarte). Contrato de ReportesSandbox:
//   GET  /pagos/opciones?customer_id=           modos de pago (con forma SAT), cuentas, omisiones, facturas abiertas
//   POST /pagos/preparar                         vista previa del pago y del complemento (no escribe)
//   POST /pagos/registrar                        crea el pago y timbra (confirmar, clave_idempotencia) → 202
//   GET  /pagos/operacion/:id                    avance
//   POST /pagos/operacion/:id/reintentar         retoma lo que falló
//   POST /pagos/operacion/:id/descartar          solo en error_pago
//   GET  /pagos/operaciones?limite=              últimas operaciones
//   GET  /pagos/tipo-cambio?fecha=&moneda=       tipo de cambio sugerido (FIX de Banxico) en moneda base de Books por 1 unidad del pago
//   POST /pagos/preparar + borrador, formato     vista previa del complemento en PDF o XML (ArchivoService)
// Quién registró viaja en X-Aptus-Usuario-* (lo agrega PrebillApiClient cuando la llamada trae pase).

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const booksId = v => typeof v === 'string' && /^\d{1,25}$/.test(v);
const idTexto = v => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v);
const dosDecimales = n => typeof n === 'number' && Number.isFinite(n) && Number(n.toFixed(2)) === n;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const TC = /^\d{1,6}(\.\d{1,6})?$/;
const CLAVE = /^[\w-]{8,64}$/;
const OPERACION = /^[\w-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const MAX_FACTURAS_PAGO = 50;

function fechaValida(s) {
    if (typeof s !== 'string' || !FECHA.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const vacio = v => v === undefined || v === null || v === '';
function texto(src, campo, max) {
    if (vacio(src[campo])) return {};
    if (typeof src[campo] !== 'string' || src[campo].trim().length > max || CONTROL.test(src[campo])) throw new CfdiError(`${campo}: texto de hasta ${max} caracteres.`);
    return { [campo]: src[campo].trim() };
}
function tipoCambio(src, campo) {
    if (vacio(src[campo])) return {};
    const tc = typeof src[campo] === 'number' ? String(src[campo]) : src[campo];
    if (typeof tc !== 'string' || !TC.test(tc.trim()) || Number(tc) <= 0) throw new CfdiError(`${campo}: número mayor que 0, hasta 6 decimales.`);
    return { [campo]: tc.trim() };
}

export function validateOpcionesPago(query = {}) {
    if (vacio(query.customer_id)) return {};
    if (!booksId(query.customer_id)) throw new CfdiError('customer_id debe ser el ID del cliente en Books.');
    return { customer_id: query.customer_id };
}

// Reparto manual entre los CFDI de cada factura (igual que en el complemento de un pago existente).
function documentos(src) {
    if (vacio(src.documentos)) return {};
    if (!Array.isArray(src.documentos) || src.documentos.length < 1 || src.documentos.length > 200) throw new CfdiError('documentos debe ser una lista de {cfdi_id, importe}.');
    const vistos = new Set();
    return { documentos: src.documentos.map((d, i) => {
        const id = isObject(d) ? (typeof d.cfdi_id === 'string' ? Number(d.cfdi_id) : d.cfdi_id) : null;
        if (!Number.isInteger(id) || id < 1 || vistos.has(id)) throw new CfdiError(`Documento ${i + 1}: cfdi_id inválido o repetido.`);
        vistos.add(id);
        if (!dosDecimales(d.importe) || d.importe < 0.01) throw new CfdiError(`Documento ${i + 1}: importe mayor o igual a 0.01 y con 2 decimales.`);
        return { cfdi_id: id, importe: d.importe };
    }) };
}

// El pago tal como se registrará en Books, más las opciones del complemento.
export function validatePago(src = {}) {
    if (!isObject(src)) throw new CfdiError('Cuerpo inválido.');
    const cliente = idTexto(src.customer_id);
    if (!booksId(cliente)) throw new CfdiError('customer_id debe ser el ID del cliente en Books.');
    if (!fechaValida(src.fecha)) throw new CfdiError('fecha debe tener el formato AAAA-MM-DD.');
    if (typeof src.modo_pago !== 'string' || !src.modo_pago.trim() || src.modo_pago.length > 100 || CONTROL.test(src.modo_pago)) throw new CfdiError('modo_pago: elige el modo de pago de Books.');
    const cuenta = idTexto(src.cuenta_deposito_id);
    if (!booksId(cuenta)) throw new CfdiError('cuenta_deposito_id debe ser el ID de la cuenta de depósito en Books.');
    if (!Array.isArray(src.facturas) || src.facturas.length < 1 || src.facturas.length > MAX_FACTURAS_PAGO) throw new CfdiError(`facturas debe ser una lista de 1 a ${MAX_FACTURAS_PAGO} {invoice_id, importe}.`);
    const vistas = new Set();
    const facturas = src.facturas.map((f, i) => {
        const id = isObject(f) ? idTexto(f.invoice_id) : null;
        if (!booksId(id)) throw new CfdiError(`Factura ${i + 1}: invoice_id inválido.`);
        if (vistas.has(id)) throw new CfdiError(`Factura ${i + 1}: está repetida.`);
        vistas.add(id);
        if (!dosDecimales(f.importe) || f.importe < 0.01) throw new CfdiError(`Factura ${i + 1}: importe mayor o igual a 0.01 y con 2 decimales.`);
        return { invoice_id: id, importe: f.importe };
    });
    const out = {
        customer_id: cliente, fecha: src.fecha, modo_pago: src.modo_pago.trim(), cuenta_deposito_id: cuenta, facturas,
        ...texto(src, 'referencia', 100), ...texto(src, 'descripcion', 500), ...tipoCambio(src, 'tipo_cambio'), ...tipoCambio(src, 'tipo_cambio_cfdi'), ...documentos(src),
    };
    if (!vacio(src.tc_fuente)) {
        if (!FUENTES_TC.includes(src.tc_fuente)) throw new CfdiError(`tc_fuente debe ser ${FUENTES_TC.join(', ')}.`);
        out.tc_fuente = src.tc_fuente;
    }
    if (out.tc_fuente === 'manual' && !out.tipo_cambio_cfdi) throw new CfdiError('Con tc_fuente manual falta tipo_cambio_cfdi.');
    if (src.separar === true) out.separar = true;
    if (src.confirmar_tipo_cambio === true) out.confirmar_tipo_cambio = true;
    return out;
}

// Tipo de cambio sugerido para un pago: fecha (AAAA-MM-DD) y moneda (3 letras).
export function validateTipoCambioPago(query = {}) {
    if (!fechaValida(query.fecha)) throw new CfdiError('fecha debe tener el formato AAAA-MM-DD.');
    if (typeof query.moneda !== 'string' || !/^[A-Za-z]{3}$/.test(query.moneda)) throw new CfdiError('moneda debe ser el código de 3 letras.');
    return { fecha: query.fecha, moneda: query.moneda.toUpperCase() };
}

// Crea el pago en Books: exige confirmar y la clave de idempotencia (reintentarla no duplica el pago).
export function validateRegistrar(body) {
    if (!isObject(body) || body.confirmar !== true) throw new CfdiError('Falta confirmar la operación (confirmar: true).');
    if (typeof body.clave_idempotencia !== 'string' || !CLAVE.test(body.clave_idempotencia)) throw new CfdiError('Falta clave_idempotencia (8 a 64 caracteres).');
    return { ...validatePago(body), clave_idempotencia: body.clave_idempotencia, confirmar: true };
}

// Registrar escribe en Books: solo con un usuario que entró con Zoho, para que quede quién creó el pago.
// APTUS_PAGOS_SIN_PASE=1 lo permite sin pase (solo para pruebas locales).
export function exigirUsuario({ usuario = usuarioActual(), env = process.env } = {}) {
    if (usuario || env.APTUS_PAGOS_SIN_PASE === '1') return;
    throw new CfdiError('Entra con Zoho para registrar pagos en Books.', 401, { stage: 'auth' });
}

const unexpected = what => new CfdiError(`El servicio de Aptus devolvió ${what} con formato inesperado.`, 502, { stage: 'response', outcome_unknown: true });
const idOperacion = v => (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && OPERACION.test(v));
export const esOperacion = d => isObject(d) && idOperacion(d.operacion_id) && typeof d.estado === 'string';
const operacionId = id => {
    const s = idTexto(id);
    if (typeof s !== 'string' || !OPERACION.test(s)) throw new CfdiError('ID de operación inválido.');
    return encodeURIComponent(s);
};

export default class RegistrarPagoService {
    constructor(organizationId, { api = null, req = null } = {}) {
        if (typeof organizationId !== 'string' || !/^\d{1,20}$/.test(organizationId)) throw new CfdiError('Organización inválida.');
        this.api = api ?? new PrebillApiClient(organizationId, { req });
    }
    async opciones(query = {}) {
        return this.api.request('get', '/pagos/opciones', { params: validateOpcionesPago(query), stage: 'pagos_opciones', timeout: 25000 });
    }
    async tipoCambio(query = {}) {
        return this.api.request('get', '/pagos/tipo-cambio', { params: validateTipoCambioPago(query), stage: 'pagos_tipo_cambio', timeout: 25000 });
    }
    async operaciones(query = {}) {
        const limite = query.limite;
        if (limite !== undefined && (typeof limite !== 'string' || !/^\d{1,3}$/.test(limite) || Number(limite) < 1)) throw new CfdiError('limite debe ser un número de 1 a 999.');
        return this.api.request('get', '/pagos/operaciones', { params: limite ? { limite } : {}, stage: 'pagos_operaciones' });
    }
    async preparar(body = {}) {
        return this.api.request('post', '/pagos/preparar', { data: validatePago(body), stage: 'pagos_preparar', timeout: 25000 });
    }
    async registrar(body, opciones = {}) {
        const data = validateRegistrar(body);
        exigirUsuario(opciones);
        const r = await this.api.request('post', '/pagos/registrar', { data, stage: 'pagos_registrar', timeout: 25000 });
        if (!esOperacion(r)) throw unexpected('la operación del pago');
        return r;
    }
    async operacion(id) {
        const r = await this.api.request('get', `/pagos/operacion/${operacionId(id)}`, { stage: 'pagos_operacion' });
        if (!esOperacion(r)) throw unexpected('la operación del pago');
        return r;
    }
    // Reintentar y descartar también tocan Books: confirmar y usuario con pase, igual que registrar.
    async accion(id, accion, body, opciones = {}) {
        if (!['reintentar', 'descartar'].includes(accion)) throw new CfdiError('Acción inválida.');
        const ruta = operacionId(id);
        if (!isObject(body) || body.confirmar !== true) throw new CfdiError('Falta confirmar la operación (confirmar: true).');
        exigirUsuario(opciones);
        const r = await this.api.request('post', `/pagos/operacion/${ruta}/${accion}`, { data: { confirmar: true }, stage: 'pagos_' + accion, timeout: 25000 });
        if (!esOperacion(r)) throw unexpected('la operación del pago');
        return r;
    }
}
