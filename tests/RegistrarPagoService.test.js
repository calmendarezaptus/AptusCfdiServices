import test from 'node:test';
import assert from 'node:assert/strict';
import RegistrarPagoService, { exigirUsuario, validatePago, validateRegistrar } from '../services/RegistrarPagoService.js';
import app from '../index.js';

const PAGO = { cliente_id: '446794000018976759', fecha: '2026-12-17', forma_pago: '03', cuenta_id: '446794000000000361', moneda: 'MXN', facturas: [{ invoice_id: '446794000021109021', importe: 1160 }] };
const fakeApi = respuesta => {
    const llamadas = [];
    return { llamadas, request: async (method, path, opts) => { llamadas.push({ method, path, opts }); return typeof respuesta === 'function' ? respuesta(path) : respuesta; } };
};
const USUARIO = { usuario: { uid: '1', email: 'x@y.z' }, env: {} };

test('validatePago: cuerpo normalizado y rechazos', () => {
    assert.deepEqual(validatePago({ ...PAGO, referencia: '  SPEI 123 ', extra: 'se ignora' }), { ...PAGO, referencia: 'SPEI 123' });
    assert.deepEqual(validatePago({ ...PAGO, moneda: 'usd', tipo_cambio: 17.25 }).tipo_cambio, '17.25');
    assert.equal(validatePago({ ...PAGO, cliente_id: 446794 }).cliente_id, '446794');
    const malos = [
        { cliente_id: 'abc' }, { fecha: '2026-13-01' }, { fecha: '17/12/2026' }, { forma_pago: '99' }, { forma_pago: '3' }, { cuenta_id: '' },
        { moneda: 'GBP' }, { moneda: 'USD' }, { moneda: 'USD', tipo_cambio: '0' }, { tipo_cambio: '17.2' }, { referencia: 'x'.repeat(101) },
        { facturas: [] }, { facturas: [{ invoice_id: '1', importe: 0 }] }, { facturas: [{ invoice_id: '1', importe: 1.234 }] },
        { facturas: [{ invoice_id: '1', importe: 1 }, { invoice_id: '1', importe: 2 }] }, { facturas: Array.from({ length: 51 }, (_, i) => ({ invoice_id: String(i + 1), importe: 1 })) },
    ];
    for (const m of malos) assert.throws(() => validatePago({ ...PAGO, ...m }), /./, JSON.stringify(m));
});

test('validateRegistrar: confirmar y solicitud_id obligatorios', () => {
    assert.throws(() => validateRegistrar({ ...PAGO, solicitud_id: 'abcdefgh-1' }), /confirmar/);
    assert.throws(() => validateRegistrar({ ...PAGO, confirmar: true }), /solicitud_id/);
    assert.throws(() => validateRegistrar({ ...PAGO, confirmar: true, solicitud_id: 'corta' }), /solicitud_id/);
    const ok = validateRegistrar({ ...PAGO, confirmar: true, solicitud_id: 'abcdefgh-1', confirmar_tipo_cambio: true });
    assert.equal(ok.confirmar, true); assert.equal(ok.solicitud_id, 'abcdefgh-1'); assert.equal(ok.confirmar_tipo_cambio, true);
});

test('exigirUsuario: sin pase no se registra (salvo APTUS_PAGOS_SIN_PASE=1)', () => {
    assert.throws(() => exigirUsuario({ usuario: null, env: {} }), e => e.status === 401 && e.stage === 'auth');
    assert.doesNotThrow(() => exigirUsuario({ usuario: null, env: { APTUS_PAGOS_SIN_PASE: '1' } }));
    assert.doesNotThrow(() => exigirUsuario(USUARIO));
});

test('servicio: rutas de ReportesSandbox y validación de la respuesta', async () => {
    const api = fakeApi(path => path.startsWith('/pagos/opciones') ? { cuentas: [] } : { operacion_id: 'op-1', estado: 'registrando_pago' });
    const s = new RegistrarPagoService('636939444', { api });
    await s.opciones({ cliente_id: '446794000018976759' });
    assert.deepEqual(api.llamadas[0].opts.params, { cliente_id: '446794000018976759' });
    await assert.rejects(s.opciones({ cliente_id: 'x' }), /cliente_id/);
    await s.preparar(PAGO);
    assert.equal(api.llamadas[1].path, '/pagos/preparar');
    await assert.rejects(s.registrar({ ...PAGO, confirmar: true, solicitud_id: 'abcdefgh-1' }, { usuario: null, env: {} }), e => e.status === 401);
    assert.equal(api.llamadas.length, 2, 'sin pase no llega al servidor');
    const r = await s.registrar({ ...PAGO, confirmar: true, solicitud_id: 'abcdefgh-1' }, USUARIO);
    assert.equal(r.operacion_id, 'op-1');
    assert.equal(api.llamadas[2].path, '/pagos/registrar-y-timbrar');
    assert.equal(api.llamadas[2].opts.data.solicitud_id, 'abcdefgh-1');
    await s.operacion('op-1');
    assert.equal(api.llamadas[3].path, '/pagos/operacion/op-1');
    await assert.rejects(s.operacion('../x'), /operación/);
    const raro = new RegistrarPagoService('636939444', { api: fakeApi({ ok: true }) });
    await assert.rejects(raro.registrar({ ...PAGO, confirmar: true, solicitud_id: 'abcdefgh-1' }, USUARIO), e => e.status === 502 && e.outcome_unknown === true);
});

test('rutas de pagos: validación sin red y sin pase', async () => {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/636939444`;
    const send = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const original = console.error; console.error = () => {};
    const log = console.log; console.log = () => {};
    try {
        assert.equal((await send('GET', '/pagos/opciones')).status, 503);
        assert.equal((await send('GET', '/pagos/opciones?cliente_id=x')).status, 400);
        assert.equal((await send('GET', '/pagos/operacion/op-1')).status, 503);
        assert.equal((await send('POST', '/pagos/preparar', PAGO)).status, 503);
        assert.equal((await send('POST', '/pagos/preparar', { ...PAGO, forma_pago: '99' })).status, 400);
        assert.equal((await send('POST', '/pagos/registrar-y-timbrar', PAGO)).status, 400);
        const sinPase = await send('POST', '/pagos/registrar-y-timbrar', { ...PAGO, confirmar: true, solicitud_id: 'abcdefgh-1' });
        assert.equal(sinPase.status, 401);
        assert.equal((await sinPase.json()).stage, 'auth');
    } finally { console.error = original; console.log = log; server.close(); }
});
