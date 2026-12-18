import PrebillApiClient from '../core/PrebillApiClient.js';
import { usuarioActual } from '../core/pase.js';
import { CfdiError } from './CfdiService.js';

// Registrar un pago en Books y timbrar su complemento en un solo paso. Esta función solo valida y pasa la
// solicitud a ReportesSandbox, que es quien crea el pago en Books, timbra (modo prueba) y lleva la
// operación de principio a fin (idempotencia por solicitud_id y recuperación si el timbrado falla).
//   GET  /pagos/opciones[?cliente_id=]        clientes, cuentas de depósito, formas de pago y facturas con saldo
//   POST /pagos/preparar                       vista previa del pago y del complemento (no escribe)
//   POST /pagos/registrar-y-timbrar            crea el pago en Books y timbra (confirmar: true, solicitud_id) → 202
//   GET  /pagos/operacion/:id                  avance de la operación
// Contrato propuesto; ReportesSandbox confirma la forma final.

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const booksId = v => typeof v === 'string' && /^\d{1,25}$/.test(v);
const idTexto = v => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v);
const dosDecimales = n => typeof n === 'number' && Number.isFinite(n) && Number(n.toFixed(2)) === n;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const TC = /^\d{1,6}(\.\d{1,6})?$/;
const SOLICITUD = /^[\w-]{8,64}$/;
const OPERACION = /^[\w-]{1,64}$/;
export const MONEDAS_PAGO = ['MXN', 'USD', 'EUR'];
export const MAX_FACTURAS_PAGO = 50;

function fechaValida(s) {
    if (typeof s !== 'string' || !FECHA.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function validateOpcionesPago(query = {}) {
    if (query.cliente_id === undefined || query.cliente_id === '') return {};
    if (!booksId(query.cliente_id)) throw new CfdiError('cliente_id debe ser el ID del cliente en Books.');
    return { cliente_id: query.cliente_id };
}

// El pago tal como se registrará en Books: cliente, fecha, forma de pago (SAT), cuenta de depósito, moneda,
// tipo de cambio (solo si no es MXN), referencia y el monto aplicado a cada factura.
export function validatePago(src = {}) {
    if (!isObject(src)) throw new CfdiError('Cuerpo inválido.');
    const cliente = idTexto(src.cliente_id);
    if (!booksId(cliente)) throw new CfdiError('cliente_id debe ser el ID del cliente en Books.');
    if (!fechaValida(src.fecha)) throw new CfdiError('fecha debe tener el formato AAAA-MM-DD.');
    if (typeof src.forma_pago !== 'string' || !/^\d{2}$/.test(src.forma_pago)) throw new CfdiError('forma_pago debe ser la clave del SAT (dos dígitos).');
    if (src.forma_pago === '99') throw new CfdiError('Un pago no puede registrarse con forma de pago 99 (por definir).');
    const cuenta = idTexto(src.cuenta_id);
    if (!booksId(cuenta)) throw new CfdiError('cuenta_id debe ser el ID de la cuenta de depósito en Books.');
    const moneda = typeof src.moneda === 'string' ? src.moneda.toUpperCase() : src.moneda;
    if (!MONEDAS_PAGO.includes(moneda)) throw new CfdiError(`moneda debe ser ${MONEDAS_PAGO.join(', ')}.`);
    const out = { cliente_id: cliente, fecha: src.fecha, forma_pago: src.forma_pago, cuenta_id: cuenta, moneda };
    if (moneda !== 'MXN') {
        const tc = typeof src.tipo_cambio === 'number' ? String(src.tipo_cambio) : src.tipo_cambio;
        if (typeof tc !== 'string' || !TC.test(tc.trim()) || Number(tc) <= 0) throw new CfdiError('tipo_cambio es obligatorio para pagos en moneda extranjera (número mayor que 0, hasta 6 decimales).');
        out.tipo_cambio = tc.trim();
    } else if (src.tipo_cambio !== undefined && src.tipo_cambio !== null && src.tipo_cambio !== '') {
        throw new CfdiError('Un pago en MXN no lleva tipo_cambio.');
    }
    if (src.referencia !== undefined && src.referencia !== null && src.referencia !== '') {
        if (typeof src.referencia !== 'string' || src.referencia.trim().length > 100 || /[\u0000-\u001f]/.test(src.referencia)) throw new CfdiError('referencia: texto de hasta 100 caracteres.');
        out.referencia = src.referencia.trim();
    }
    if (!Array.isArray(src.facturas) || src.facturas.length < 1 || src.facturas.length > MAX_FACTURAS_PAGO) throw new CfdiError(`facturas debe ser una lista de 1 a ${MAX_FACTURAS_PAGO} {invoice_id, importe}.`);
    const vistas = new Set();
    out.facturas = src.facturas.map((f, i) => {
        const id = isObject(f) ? idTexto(f.invoice_id) : null;
        if (!booksId(id)) throw new CfdiError(`Factura ${i + 1}: invoice_id inválido.`);
        if (vistas.has(id)) throw new CfdiError(`Factura ${i + 1}: está repetida.`);
        vistas.add(id);
        if (!dosDecimales(f.importe) || f.importe < 0.01) throw new CfdiError(`Factura ${i + 1}: importe mayor o igual a 0.01 y con 2 decimales.`);
        return { invoice_id: id, importe: f.importe };
    });
    return out;
}

// Crea el pago en Books: exige confirmar y la llave de la solicitud (reintentarla no duplica el pago).
export function validateRegistrar(body) {
    if (!isObject(body) || body.confirmar !== true) throw new CfdiError('Falta confirmar la operación (confirmar: true).');
    if (typeof body.solicitud_id !== 'string' || !SOLICITUD.test(body.solicitud_id)) throw new CfdiError('Falta solicitud_id (llave de la solicitud, 8 a 64 caracteres).');
    const out = { ...validatePago(body), solicitud_id: body.solicitud_id, confirmar: true };
    if (body.confirmar_tipo_cambio === true) out.confirmar_tipo_cambio = true;
    return out;
}

// Registrar escribe en Books: solo con un usuario que entró con Zoho, para que quede quién creó el pago.
// APTUS_PAGOS_SIN_PASE=1 lo permite sin pase (solo para pruebas locales).
export function exigirUsuario({ usuario = usuarioActual(), env = process.env } = {}) {
    if (usuario || env.APTUS_PAGOS_SIN_PASE === '1') return;
    throw new CfdiError('Entra con Zoho para registrar pagos en Books.', 401, { stage: 'auth' });
}

const unexpected = what => new CfdiError(`El servicio de Aptus devolvió ${what} con formato inesperado.`, 502, { stage: 'response', outcome_unknown: true });
export const esOperacion = d => isObject(d) && typeof d.operacion_id === 'string' && OPERACION.test(d.operacion_id) && typeof d.estado === 'string';

export default class RegistrarPagoService {
    constructor(organizationId, { api = null, req = null } = {}) {
        if (typeof organizationId !== 'string' || !/^\d{1,20}$/.test(organizationId)) throw new CfdiError('Organización inválida.');
        this.api = api ?? new PrebillApiClient(organizationId, { req });
    }
    async opciones(query = {}) {
        return this.api.request('get', '/pagos/opciones', { params: validateOpcionesPago(query), stage: 'pagos_opciones', timeout: 25000 });
    }
    async preparar(body = {}) {
        return this.api.request('post', '/pagos/preparar', { data: validatePago(body), stage: 'pagos_preparar', timeout: 25000 });
    }
    async registrar(body, opciones = {}) {
        const data = validateRegistrar(body);
        exigirUsuario(opciones);
        const r = await this.api.request('post', '/pagos/registrar-y-timbrar', { data, stage: 'pagos_registrar', timeout: 25000 });
        if (!esOperacion(r)) throw unexpected('la operación del pago');
        return r;
    }
    async operacion(id) {
        if (typeof id !== 'string' || !OPERACION.test(id)) throw new CfdiError('ID de operación inválido.');
        const r = await this.api.request('get', `/pagos/operacion/${encodeURIComponent(id)}`, { stage: 'pagos_operacion' });
        if (!esOperacion(r)) throw unexpected('la operación del pago');
        return r;
    }
}
