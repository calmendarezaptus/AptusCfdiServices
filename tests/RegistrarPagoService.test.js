// Estas pruebas llaman las rutas sin sesión: el interruptor general apaga "Entrar con Zoho" (el estándar es exigir).
process.env.APTUS_AUTH_MODO = 'apagado';
import test from 'node:test';
import assert from 'node:assert/strict';
import RegistrarPagoService, { exigirUsuario, validatePago, validateRegistrar } from '../services/RegistrarPagoService.js';
import app from '../index.js';

const PAGO = { customer_id: '446794000018976759', fecha: '2026-12-17', modo_pago: 'Transferencia bancaria', cuenta_deposito_id: '446794000000000361', facturas: [{ invoice_id: '446794000021109021', importe: 1160 }] };
const REG = { ...PAGO, confirmar: true, clave_idempotencia: 'abcdefgh-1' };
const fakeApi = respuesta => {
    const llamadas = [];
    return { llamadas, request: async (method, path, opts) => { llamadas.push({ method, path, opts }); return typeof respuesta === 'function' ? respuesta(path) : respuesta; } };
};
const USUARIO = { usuario: { uid: '1', email: 'x@y.z' }, env: {} };

test('validatePago: cuerpo normalizado, opciones del complemento y rechazos', () => {
    assert.deepEqual(validatePago({ ...PAGO, referencia: '  SPEI 123 ', extra: 'se ignora' }), { ...PAGO, referencia: 'SPEI 123' });
    const c = validatePago({ ...PAGO, tipo_cambio: 17.25, tc_fuente: 'manual', tipo_cambio_cfdi: '17.3', separar: true, confirmar_tipo_cambio: true, documentos: [{ cfdi_id: '7', importe: 10 }], descripcion: 'Pago noviembre' });
    assert.equal(c.tipo_cambio, '17.25'); assert.equal(c.tipo_cambio_cfdi, '17.3'); assert.equal(c.separar, true); assert.equal(c.confirmar_tipo_cambio, true);
    assert.deepEqual(c.documentos, [{ cfdi_id: 7, importe: 10 }]); assert.equal(c.descripcion, 'Pago noviembre');
    assert.equal(validatePago({ ...PAGO, customer_id: 446794 }).customer_id, '446794');
    const malos = [
        { customer_id: 'abc' }, { fecha: '2026-13-01' }, { fecha: '17/12/2026' }, { modo_pago: '' }, { modo_pago: 'x'.repeat(101) }, { cuenta_deposito_id: '' },
        { tipo_cambio: '0' }, { tipo_cambio: 'abc' }, { tc_fuente: 'sat' }, { tc_fuente: 'manual' }, { referencia: 'x'.repeat(101) }, { descripcion: 'a\u0001b' },
        { documentos: [{ cfdi_id: 1, importe: 0 }] }, { documentos: [{ cfdi_id: 1, importe: 1 }, { cfdi_id: 1, importe: 2 }] },
        { facturas: [] }, { facturas: [{ invoice_id: '1', importe: 0 }] }, { facturas: [{ invoice_id: '1', importe: 1.234 }] },
        { facturas: [{ invoice_id: '1', importe: 1 }, { invoice_id: '1', importe: 2 }] }, { facturas: Array.from({ length: 51 }, (_, i) => ({ invoice_id: String(i + 1), importe: 1 })) },
    ];
    for (const m of malos) assert.throws(() => validatePago({ ...PAGO, ...m }), /./, JSON.stringify(m));
});

test('validateRegistrar: confirmar y clave_idempotencia obligatorios', () => {
    assert.throws(() => validateRegistrar({ ...PAGO, clave_idempotencia: 'abcdefgh-1' }), /confirmar/);
    assert.throws(() => validateRegistrar({ ...PAGO, confirmar: true }), /clave_idempotencia/);
    assert.throws(() => validateRegistrar({ ...PAGO, confirmar: true, clave_idempotencia: 'corta' }), /clave_idempotencia/);
    const ok = validateRegistrar(REG);
    assert.equal(ok.confirmar, true); assert.equal(ok.clave_idempotencia, 'abcdefgh-1');
});

test('exigirUsuario: sin pase no se registra (salvo APTUS_PAGOS_SIN_PASE=1)', () => {
    assert.throws(() => exigirUsuario({ usuario: null, env: {} }), e => e.status === 401 && e.stage === 'auth');
    assert.doesNotThrow(() => exigirUsuario({ usuario: null, env: { APTUS_PAGOS_SIN_PASE: '1' } }));
    assert.doesNotThrow(() => exigirUsuario(USUARIO));
});

test('servicio: rutas de ReportesSandbox y validación de la respuesta', async () => {
    const api = fakeApi(path => path === '/pagos/opciones' ? { activo: true } : { operacion_id: 41, estado: 'creando_pago' });
    const s = new RegistrarPagoService('636939444', { api });
    await s.opciones({ customer_id: '446794000018976759' });
    assert.deepEqual(api.llamadas[0].opts.params, { customer_id: '446794000018976759' });
    await assert.rejects(s.opciones({ customer_id: 'x' }), /customer_id/);
    await s.preparar(PAGO);
    assert.equal(api.llamadas[1].path, '/pagos/preparar');
    await assert.rejects(s.registrar(REG, { usuario: null, env: {} }), e => e.status === 401);
    assert.equal(api.llamadas.length, 2, 'sin pase no llega al servidor');
    const r = await s.registrar(REG, USUARIO);
    assert.equal(r.operacion_id, 41);
    assert.equal(api.llamadas[2].path, '/pagos/registrar');
    assert.equal(api.llamadas[2].opts.data.clave_idempotencia, 'abcdefgh-1');
    await s.operacion(41);
    assert.equal(api.llamadas[3].path, '/pagos/operacion/41');
    await assert.rejects(s.operacion('../x'), /operación/);
    await s.accion('41', 'reintentar', { confirmar: true }, USUARIO);
    assert.equal(api.llamadas[4].path, '/pagos/operacion/41/reintentar');
    await assert.rejects(s.accion('41', 'descartar', {}, USUARIO), /confirmar/);
    await assert.rejects(s.accion('41', 'descartar', { confirmar: true }, { usuario: null, env: {} }), e => e.status === 401);
    await assert.rejects(s.accion('41', 'borrar', { confirmar: true }, USUARIO), /Acción/);
    await s.tipoCambio({ fecha: '2026-12-18', moneda: 'mxn' });
    assert.deepEqual(api.llamadas.at(-1).opts.params, { fecha: '2026-12-18', moneda: 'MXN' });
    await assert.rejects(s.tipoCambio({ fecha: '18/12/2026', moneda: 'MXN' }), /fecha/);
    await assert.rejects(s.tipoCambio({ fecha: '2026-12-18', moneda: 'PESOS' }), /moneda/);
    await s.operaciones();
    assert.equal(api.llamadas.at(-1).path, '/pagos/operaciones');
    await s.operaciones({ limite: '20' });
    assert.deepEqual(api.llamadas.at(-1).opts.params, { limite: '20' });
    await assert.rejects(s.operaciones({ limite: 'x' }), /limite/);
    const raro = new RegistrarPagoService('636939444', { api: fakeApi({ ok: true }) });
    await assert.rejects(raro.registrar(REG, USUARIO), e => e.status === 502 && e.outcome_unknown === true);
});

test('rutas de pagos: validación sin red y sin pase', async () => {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/636939444`;
    const send = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const original = console.error; console.error = () => {};
    const log = console.log; console.log = () => {};
    try {
        for (const path of ['/pagos/opciones', '/pagos/operacion/41', '/pagos/operaciones']) assert.equal((await send('GET', path)).status, 503, path);
        assert.equal((await send('GET', '/pagos/opciones?customer_id=x')).status, 400);
        assert.equal((await send('GET', '/pagos/operaciones?limite=x')).status, 400);
        assert.equal((await send('GET', '/pagos/tipo-cambio?fecha=2026-12-18&moneda=MXN')).status, 503);
        assert.equal((await send('GET', '/pagos/tipo-cambio?fecha=x&moneda=MXN')).status, 400);
        assert.equal((await send('POST', '/pagos/preparar/borrador?formato=pdf', PAGO)).status, 503);
        assert.equal((await send('POST', '/pagos/preparar/borrador?formato=zip', PAGO)).status, 400);
        assert.equal((await send('POST', '/pagos/preparar/borrador?formato=xml', { ...PAGO, complemento: 99 })).status, 400);
        assert.equal((await send('POST', '/pagos/preparar', PAGO)).status, 503);
        assert.equal((await send('POST', '/pagos/preparar', { ...PAGO, modo_pago: '' })).status, 400);
        assert.equal((await send('POST', '/pagos/registrar', PAGO)).status, 400);
        for (const [path, body] of [['/pagos/registrar', REG], ['/pagos/operacion/41/reintentar', { confirmar: true }], ['/pagos/operacion/41/descartar', { confirmar: true }]]) {
            const r = await send('POST', path, body);
            assert.equal(r.status, 401, path);
            assert.equal((await r.json()).stage, 'auth');
        }
        assert.equal((await send('POST', '/pagos/operacion/41/borrar', { confirmar: true })).status, 400);
    } finally { console.error = original; console.log = log; server.close(); }
});
