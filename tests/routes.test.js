// Estas pruebas llaman las rutas sin sesión: el interruptor general apaga "Entrar con Zoho" (el estándar es exigir).
process.env.APTUS_AUTH_MODO = 'apagado';
import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../index.js';

// Sin red: sin contexto de Catalyst la conexión falla antes de salir → 503 en JSON.
test('rutas: lecturas, validación sin red, escrituras con confirmar', async () => {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/636939444`;
    const send = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const original = console.error; console.error = () => {};
    try {
        for (const path of ['/cfdi/proveedor', '/cfdi/pendientes', '/cfdi', '/cfdi/7', '/cfdi/7/estatus', '/cfdi/7/cancelable', '/cfdi/7/acuse?formato=xml', '/cfdi/7/pdf?original=1', '/cfdi/preparar/1?moneda=mxn&tc_fuente=banxico', '/cfdi/7/pdf', '/cfdi/7/acuse', '/cfdi/preparar/446794000021109021',
            '/cfdi/preparar/446794000021109021/borrador', '/cfdi/complemento/preparar/183/borrador', '/cfdi/complemento/preparar/183/borrador?formato=xml&complemento=2', '/cfdi/complemento/preparar/183', '/pagos-por-complementar', '/clientes', '/cfdi/7/sustituir', '/clientes/446794000018976759/razones-sociales', '/cfdi/adjuntos-pendientes', '/cfdi/7/adjuntos', '/cfdi/7/quitar-prueba']) {
            const r = await send('GET', path);
            assert.equal(r.status, 503, path);
            assert.equal((await r.json()).stage, 'connection');
        }
        assert.equal((await send('GET', '/cfdi/7/zip')).status, 400);
        assert.equal((await send('GET', '/cfdi/preparar/1?tc_fuente=manual')).status, 400);
        assert.equal((await send('GET', '/cfdi/7/cancelable?motivo=09')).status, 400);
        assert.equal((await send('GET', '/cfdi/x')).status, 400);
        assert.equal((await send('GET', '/cfdi?estado=borrado')).status, 400);
        assert.equal((await send('POST', '/cfdi/timbrar', { invoice_id: '1' })).status, 400);
        assert.equal((await send('POST', '/cfdi/timbrar', { invoice_id: '1', confirmar: true })).status, 503);
        assert.equal((await send('POST', '/cfdi/complemento', { payment_id: '1' })).status, 400);
        assert.equal((await send('POST', '/cfdi/7/cancelar', { motivo: '01', confirmar: true })).status, 400);
        assert.equal((await send('POST', '/cfdi/7/cancelar', { motivo: '02', confirmar: true })).status, 503);
        for (const [path, body] of [['/cfdi/preparar-division', { invoice_id: '1', agrupar: 'concepto' }], ['/cfdi/preparar-agrupado', { invoice_ids: ['1', '2'] }], ['/cfdi/complemento/preparar/183', {}], ['/cfdi/7/sustituir', { confirmar: true }]]) {
            assert.equal((await send('POST', path, body)).status, 503, path);
        }
        assert.equal((await send('POST', '/cfdi/preparar-division', { invoice_id: '1' })).status, 400);
        for (const [path, body] of [['/cfdi/preparar-division/borrador?formato=xml', { invoice_id: '1', agrupar: 'concepto', parte: 1 }], ['/cfdi/preparar-agrupado/borrador', { invoice_ids: ['1', '2'] }], ['/cfdi/complemento/preparar/183/borrador?formato=xml', {}]]) assert.equal((await send('POST', path, body)).status, 503, path);
        assert.equal((await send('POST', '/cfdi/preparar-agrupado/borrador?formato=zip', { invoice_ids: ['1', '2'] })).status, 400);
        assert.equal((await send('GET', '/cfdi/complemento/preparar/183/borrador?complemento=99')).status, 400);
        assert.equal((await send('POST', '/cfdi/preparar-agrupado', { invoice_ids: ['1'] })).status, 400);
        assert.equal((await send('POST', '/cfdi/7/sustituir', {})).status, 400);
        assert.equal((await send('GET', '/cfdi/7/sustituir?receptor_id=x')).status, 400);
        // Adjuntos en Books: reintentar y quitar (solo prueba) exigen confirmar.
        assert.equal((await send('POST', '/cfdi/7/adjuntar', {})).status, 400);
        assert.equal((await send('POST', '/cfdi/7/adjuntar', { confirmar: true })).status, 503);
        assert.equal((await send('DELETE', '/cfdi/7/adjuntos', {})).status, 400);
        assert.equal((await send('DELETE', '/cfdi/7/adjuntos', { confirmar: true })).status, 503);
        assert.equal((await send('POST', '/cfdi/7/quitar-prueba', {})).status, 400);
        assert.equal((await send('POST', '/cfdi/7/quitar-prueba', { confirmar: true })).status, 503);
        assert.equal((await send('POST', '/cfdi/x/quitar-prueba', { confirmar: true })).status, 400);
        assert.equal((await send('POST', '/cfdi/x/adjuntar', { confirmar: true })).status, 400);
        assert.equal((await send('PATCH', '/cfdi/7', {})).status, 404);
        assert.equal((await send('DELETE', '/cfdi/7')).status, 404);
        assert.equal((await fetch(base.replace('636939444', 'abc') + '/cfdi')).status, 400);
    } finally { server.close(); console.error = original; }
});
