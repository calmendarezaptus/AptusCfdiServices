import test from 'node:test';
import assert from 'node:assert/strict';
import CfdiService, { conTrabajo, validateAgrupado, validateDivision, validateReceptor, validateSustituir, validatePrepararComplemento, validateCancelar, validateComplemento, validateLista, validateMonedaTc, validateTimbrar, validateConceptoUnico, validateFiscales } from '../services/CfdiService.js';
import ArchivoService from '../services/ArchivoService.js';

const UUID = '843B5A51-A5C8-4CA9-BCC0-396179F37ECC';

test('timbrar y complemento: confirmar obligatorio e IDs de Books', () => {
    assert.throws(() => validateTimbrar({ invoice_id: '446794000021109021' }), /confirmar/);
    assert.throws(() => validateTimbrar({ invoice_id: '446794000021109021', confirmar: 'true' }), /confirmar/);
    assert.throws(() => validateTimbrar({ invoice_id: 'INV-1', confirmar: true }), /invoice_id/);
    assert.deepEqual(validateTimbrar({ invoice_id: '446794000021109021', confirmar: true, prueba: false, emisor: 'x' }), { invoice_id: '446794000021109021', confirmar: true });
    assert.deepEqual(validateComplemento({ payment_id: 183, confirmar: true }), { payment_id: '183', confirmar: true });
    assert.throws(() => validateComplemento({ payment_id: '1;2', confirmar: true }), /payment_id/);
});

test('cancelar: motivo 01-04; sustituto solo y siempre con 01', () => {
    assert.deepEqual(validateCancelar({ motivo: '02', confirmar: true }), { motivo: '02', confirmar: true });
    assert.deepEqual(validateCancelar({ motivo: '01', sustituto: ' ' + UUID.toLowerCase(), confirmar: true }), { motivo: '01', sustituto: UUID, confirmar: true });
    assert.throws(() => validateCancelar({ motivo: '01', confirmar: true }), /sustituye/);
    assert.throws(() => validateCancelar({ motivo: '02', sustituto: UUID, confirmar: true }), /solo aplica/);
    assert.throws(() => validateCancelar({ motivo: '05', confirmar: true }), /motivo/);
    assert.throws(() => validateCancelar({ motivo: '02' }), /confirmar/);
});

test('lista: solo filtros conocidos', () => {
    assert.deepEqual(validateLista({ tipo: 'P', estado: 'vigente,cancelado', invoice_number: 'INV-000856', otro: 'x', token: 'y' }), { tipo: 'P', estado: 'vigente,cancelado', invoice_number: 'INV-000856' });
    assert.throws(() => validateLista({ estado: 'borrado' }), /estado/);
    assert.deepEqual(validateLista({ origen: 'creator' }), { origen: 'creator' });
    assert.throws(() => validateLista({ origen: 'books' }), /origen/);
});

test('servicio: rutas de ReportesSandbox, cuerpos limpios y respuestas revisadas', async () => {
    const calls = [];
    const api = { request: async (m, p, o) => { calls.push([m, p, o.params ?? null, o.data ?? null]); return p === '/cfdi/timbrar' || p === '/cfdi/complemento' ? { cfdi_id: 7, estado: 'timbrando' } : { ok: true }; } };
    const s = new CfdiService('636939444', { api });
    await s.timbrar({ invoice_id: '446794000021109021', confirmar: true });
    await s.complemento({ payment_id: '183', confirmar: true });
    await s.cancelar('7', { motivo: '02', confirmar: true });
    await s.pendientes({ todas: '1' });
    await s.get('7', { solicitud: '1' });
    await s.preparar('446794000021109021');
    assert.deepEqual(calls.map(c => [c[0], c[1]]), [['post', '/cfdi/timbrar'], ['post', '/cfdi/complemento'], ['post', '/cfdi/7/cancelar'], ['get', '/cfdi/pendientes'], ['get', '/cfdi/7'], ['get', '/cfdi/preparar/446794000021109021']]);
    assert.deepEqual(calls[0][3], { invoice_id: '446794000021109021', confirmar: true });
    const raro = new CfdiService('636939444', { api: { request: async () => ({ estado: 'timbrando' }) } });
    await assert.rejects(raro.timbrar({ invoice_id: '1', confirmar: true }), e => e.status === 502 && e.outcome_unknown === true);
    await assert.rejects(s.get('x'), e => e.status === 400);
    assert.throws(() => new CfdiService('abc', { api }), /Organización/);
});

test('archivos: binario con el tipo correcto; errores sin el token', async () => {
    const config = { get: async () => ({ endpoint: 'https://x.test/api/', token: 'S3CR3T' }) };
    const calls = [];
    const pdf = new ArchivoService('636939444', { config, http: { request: async o => { calls.push(o); return { headers: { 'content-type': 'application/pdf', 'x-archivo-fuente': calls.length === 1 ? 'books' : 'otra' }, data: Buffer.from('%PDF') }; } } });
    const r = await pdf.cfdi('7', 'acuse');
    assert.equal(r.filename, 'CFDI-7-acuse.pdf');
    assert.equal(r.fuente, 'books');
    assert.equal(calls[0].url, 'https://x.test/api/cfdi/7/acuse');
    assert.equal(calls[0].responseType, 'arraybuffer');
    await pdf.borrador('446794000021109021');
    assert.deepEqual(calls[1].params, { borrador: '1', token: 'S3CR3T' });
    await assert.rejects(pdf.cfdi('7', 'xml'), e => e.status === 502 && /inesperado/.test(e.message)); // pidió XML y llegó PDF
    await assert.rejects(pdf.cfdi('7', 'zip'), e => e.status === 400);
    const err = new ArchivoService('636939444', { config, http: { request: async () => { throw Object.assign(new Error('https://x.test?token=S3CR3T'), { response: { status: 404, data: Buffer.from('{"error":"El PDF todavía no está disponible"}') } }); } } });
    await assert.rejects(err.cfdi('7', 'pdf'), e => e.status === 404 && /todavía/.test(e.message) && !/S3CR3T/.test(e.message));
    const lento = new ArchivoService('636939444', { config, http: { request: async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); } } });
    await assert.rejects(lento.cfdi('7', 'pdf'), e => e.status === 504);
});

test('moneda y tipo de cambio: valores conocidos; manual exige TC válido; complementos sin moneda', () => {
    assert.deepEqual(validateMonedaTc({ moneda: 'mxn', tc_fuente: 'manual', tipo_cambio: '19.5', otro: 1 }), { moneda: 'mxn', tc_fuente: 'manual', tipo_cambio: 19.5 });
    assert.deepEqual(validateMonedaTc({ tc_fuente: 'banxico' }), { tc_fuente: 'banxico' });
    assert.throws(() => validateMonedaTc({ tc_fuente: 'manual' }), /Escribe/);
    assert.throws(() => validateMonedaTc({ tc_fuente: 'books', tipo_cambio: '19' }), /solo se escribe/);
    assert.throws(() => validateMonedaTc({ tc_fuente: 'manual', tipo_cambio: '19.1234567' }), /6 decimales/);
    assert.throws(() => validateMonedaTc({ tc_fuente: 'manual', tipo_cambio: '0' }), /mayor que 0/);
    assert.deepEqual(validateMonedaTc({ moneda: 'USD' }), { moneda: 'usd' });
    assert.throws(() => validateMonedaTc({ moneda: 'gbp' }), /factura, MXN, USD o EUR/);
    assert.throws(() => validateMonedaTc({ moneda: 'mxn' }, { conMoneda: false }), /complemento/);
    assert.deepEqual(validateTimbrar({ invoice_id: '1', confirmar: true, moneda: 'factura', tc_fuente: 'manual', tipo_cambio: 22, confirmar_tipo_cambio: true }),
        { invoice_id: '1', confirmar: true, moneda: 'factura', tc_fuente: 'manual', tipo_cambio: 22, confirmar_tipo_cambio: true });
    assert.deepEqual(validateComplemento({ payment_id: '9', confirmar: true, tc_fuente: 'banxico', confirmar_tipo_cambio: 'si' }), { payment_id: '9', confirmar: true, tc_fuente: 'banxico' });
});

test('cancelable y archivos: parámetros limpios', async () => {
    const calls = [];
    const s = new CfdiService('636939444', { api: { request: async (m, p, o) => { calls.push([p, o.params]); return {}; } } });
    await s.cancelable('3', { motivo: '01', sustituto: '843b5a51-a5c8-4ca9-bcc0-396179f37ecc', x: 1 });
    await s.preparar('446794000031321005', { moneda: 'mxn', tc_fuente: 'banxico' });
    assert.deepEqual(calls, [['/cfdi/3/cancelable', { motivo: '01', sustituto: '843B5A51-A5C8-4CA9-BCC0-396179F37ECC' }], ['/cfdi/preparar/446794000031321005', { moneda: 'mxn', tc_fuente: 'banxico' }]]);
    await assert.rejects(s.cancelable('3', { motivo: '09' }), /motivo/);
    const pedidas = [];
    const a = new ArchivoService('636939444', { config: { get: async () => ({ endpoint: 'https://x.test', token: 't' }) },
        http: { request: async o => { pedidas.push([o.url, o.params]); return { headers: { 'content-type': o.params.formato === 'xml' ? 'application/xml' : 'application/pdf' }, data: Buffer.from('x') }; } } });
    assert.equal((await a.cfdi('3', 'acuse', { formato: 'xml' })).filename, 'CFDI-3-acuse.xml');
    assert.equal((await a.cfdi('3', 'pdf', { original: '1', formato: 'xml' })).filename, 'CFDI-3-original.pdf');
    await a.borrador('446794000031321005', 'pdf', { moneda: 'mxn', tc_fuente: 'manual', tipo_cambio: '19.5' });
    assert.deepEqual(pedidas.map(p => p[1]), [{ formato: 'xml', token: 't' }, { original: '1', token: 't' }, { moneda: 'mxn', tc_fuente: 'manual', tipo_cambio: 19.5, borrador: '1', token: 't' }]);
});

test('fase 3: receptor, división, agrupado y sustituto', () => {
    assert.deepEqual(validateReceptor({}), {});
    assert.deepEqual(validateReceptor({ receptor_id: null }), { receptor_id: null });
    assert.deepEqual(validateReceptor({ receptor_id: 'principal' }), { receptor_id: 'principal' });
    assert.deepEqual(validateReceptor({ receptor_id: '3' }), { receptor_id: 3 });
    assert.throws(() => validateReceptor({ receptor_id: 0 }), /receptor_id/);
    assert.throws(() => validateReceptor({ receptor_id: '1;2' }), /receptor_id/);

    const inv = '446794000053091014';
    assert.deepEqual(validateDivision({ invoice_id: inv, partes: [{ lineas: ['446794000053091016'], receptor_id: 2 }, { lineas: [446794000053091] }], otro: 1 }),
        { invoice_id: inv, partes: [{ lineas: ['446794000053091016'], receptor_id: 2 }, { lineas: ['446794000053091'] }] });
    assert.deepEqual(validateDivision({ invoice_id: inv, partes: [{ importe: 232 }, { importe: '348.50' }], solicitud_id: 'e3b0c442-98fc' }),
        { invoice_id: inv, solicitud_id: 'e3b0c442-98fc', partes: [{ importe: 232 }, { importe: 348.5 }] });
    assert.deepEqual(validateDivision({ invoice_id: inv, agrupar: 'concepto' }), { invoice_id: inv, agrupar: 'concepto' });
    assert.throws(() => validateDivision({ invoice_id: inv, agrupar: 'concepto', partes: [] }), /no los dos/);
    assert.throws(() => validateDivision({ invoice_id: inv, partes: [{ importe: 1 }, { lineas: ['1'] }] }), /todas por importe/);
    assert.throws(() => validateDivision({ invoice_id: inv, partes: [{ importe: 1, lineas: ['1'] }] }), /uno de los dos/);
    assert.throws(() => validateDivision({ invoice_id: inv, partes: [{ importe: 0.001 }] }), /2 decimales/);
    assert.throws(() => validateDivision({ invoice_id: inv, partes: [{ lineas: [] }] }), /IDs de línea/);
    assert.throws(() => validateDivision({ invoice_id: inv, partes: [] }), /partes/);

    assert.deepEqual(validateAgrupado({ invoice_ids: ['1', 2], consolidar: true }), { invoice_ids: ['1', '2'], consolidar: true });
    assert.throws(() => validateAgrupado({ invoice_ids: ['1'] }), /de 2 a 50/);
    assert.throws(() => validateAgrupado({ invoice_ids: ['1', '1'] }), /repetidas/);
    assert.throws(() => validateAgrupado({ invoice_ids: ['1', '2'], consolidar: 'si' }), /consolidar/);

    assert.deepEqual(validateTimbrar({ invoice_id: inv, receptor_id: 4, moneda: 'USD', tc_fuente: 'banxico', confirmar: true }),
        { invoice_id: inv, confirmar: true, receptor_id: 4, moneda: 'usd', tc_fuente: 'banxico' });
    assert.deepEqual(validateTimbrar({ invoice_id: inv, partes: [{ importe: 100 }], confirmar: true }), { invoice_id: inv, partes: [{ importe: 100 }], confirmar: true });
    assert.deepEqual(validateTimbrar({ agrupado: { invoice_ids: ['1', '2'] }, receptor_id: 'principal', confirmar: true }),
        { agrupado: { invoice_ids: ['1', '2'] }, receptor_id: 'principal', confirmar: true });
    assert.throws(() => validateTimbrar({ agrupado: { invoice_ids: ['1', '2'] }, invoice_id: '1', confirmar: true }), /no van/);
    assert.throws(() => validateTimbrar({ agrupado: { invoice_ids: ['1', '2'] } }), /confirmar/);

    assert.deepEqual(validateSustituir({ confirmar: true, receptor_id: 2, confirmar_tipo_cambio: true }), { confirmar: true, receptor_id: 2, confirmar_tipo_cambio: true });
    assert.throws(() => validateSustituir({ receptor_id: 2 }), /confirmar/);

    assert.deepEqual(validatePrepararComplemento({ documentos: [{ cfdi_id: '5', importe: 45.08 }, { cfdi_id: 6, importe: 54.92 }] }), { documentos: [{ cfdi_id: 5, importe: 45.08 }, { cfdi_id: 6, importe: 54.92 }] });
    assert.throws(() => validatePrepararComplemento({ documentos: [{ cfdi_id: 5, importe: 1 }, { cfdi_id: 5, importe: 2 }] }), /repetido/);
    assert.throws(() => validatePrepararComplemento({ documentos: [{ cfdi_id: 5, importe: 1.234 }] }), /2 decimales/);
    assert.deepEqual(validateComplemento({ payment_id: '9', confirmar: true, documentos: [{ cfdi_id: 5, importe: 10 }] }), { payment_id: '9', confirmar: true, documentos: [{ cfdi_id: 5, importe: 10 }] });

    assert.ok(conTrabajo({ cfdi_id: 1 }) && conTrabajo({ cfdi_ids: [5, 6] }) && conTrabajo({ complementos: [{ cfdi_id: 7 }] }));
    assert.ok(!conTrabajo({ cfdi_ids: [] }) && !conTrabajo({ complementos: [{}] }) && !conTrabajo(null));
});

test('fase 3: rutas de ReportesSandbox', async () => {
    const calls = [];
    const api = { request: async (m, p, o) => { calls.push([m, p, o.params ?? null, o.data ?? null]); return m === 'post' && /timbrar|sustituir$/.test(p) ? { cfdi_ids: [5, 6], cfdi_id: p.endsWith('sustituir') ? 11 : undefined } : {}; } };
    const s = new CfdiService('636939444', { api });
    await s.prepararDivision({ invoice_id: '1', agrupar: 'concepto', moneda: 'eur' });
    await s.prepararAgrupado({ invoice_ids: ['1', '2'], receptor_id: 3 });
    await s.vistaSustituto('9', { receptor_id: '2' });
    await s.sustituir('9', { confirmar: true });
    await s.razonesSociales('446794000018976759', { activa: '1', x: 'y' });
    await s.prepararComplementoManual('183', { documentos: [{ cfdi_id: 2, importe: 10 }] });
    await s.timbrar({ invoice_id: '1', partes: [{ importe: 10 }], confirmar: true });
    assert.deepEqual(calls.map(c => [c[0], c[1], c[2], c[3]]), [
        ['post', '/cfdi/preparar-division', null, { invoice_id: '1', agrupar: 'concepto', moneda: 'eur' }],
        ['post', '/cfdi/preparar-agrupado', null, { invoice_ids: ['1', '2'], receptor_id: 3 }],
        ['get', '/cfdi/9/sustituir', { receptor_id: 2 }, null],
        ['post', '/cfdi/9/sustituir', null, { confirmar: true }],
        ['get', '/clientes/446794000018976759/razones-sociales', { activa: '1' }, null],
        ['post', '/cfdi/complemento/preparar/183', null, { documentos: [{ cfdi_id: 2, importe: 10 }] }],
        ['post', '/cfdi/timbrar', null, { invoice_id: '1', partes: [{ importe: 10 }], confirmar: true }],
    ]);
    await assert.rejects(s.razonesSociales('abc'), /cliente/);
    await assert.rejects(s.vistaSustituto('x'), /CFDI/);
});

test('concepto único: 1 / 0, ausente = lo que sugiera el servidor', async () => {
    assert.deepEqual(validateConceptoUnico({}), {});
    for (const v of [true, 1, '1', 'true']) assert.deepEqual(validateConceptoUnico({ concepto_unico: v }), { concepto_unico: 1 });
    for (const v of ['', false, 0, '0', 'false']) assert.deepEqual(validateConceptoUnico({ concepto_unico: v }), { concepto_unico: '' });
    assert.deepEqual(validateConceptoUnico({ concepto_unico: 'honorarios' }), { concepto_unico: 'honorarios' });
    for (const v of ['1;2', 'Honorarios', 'a b', 2, {}]) assert.throws(() => validateConceptoUnico({ concepto_unico: v }), /concepto_unico/);
    assert.deepEqual(validateTimbrar({ invoice_id: '446794000021109021', confirmar: true, concepto_unico: false }), { invoice_id: '446794000021109021', confirmar: true, concepto_unico: '' });
    const calls = []
    const s = new CfdiService('1', { api: { request: async (...a) => { calls.push(a); return { bloqueantes: [] } } } })
    await s.preparar('446794000021109021', { concepto_unico: '1', otro: 'x' })
    assert.deepEqual(calls[0][2].params, { concepto_unico: 1 })
});

test('datos fiscales: claves con forma válida, vacíos se omiten, en preparar y al timbrar', async () => {
    assert.deepEqual(validateFiscales({}), {});
    assert.deepEqual(validateFiscales({ metodo_pago: 'pue', forma_pago: '03', uso_cfdi: 'g03', regimen_fiscal: '601', otro: 'x' }), { metodo_pago: 'PUE', forma_pago: '03', uso_cfdi: 'G03', regimen_fiscal: '601' });
    assert.deepEqual(validateFiscales({ metodo_pago: '', forma_pago: null }), {});
    for (const b of [{ metodo_pago: 'XYZ' }, { forma_pago: '3' }, { uso_cfdi: 'G3;' }, { regimen_fiscal: '60' }, { forma_pago: 3 }]) assert.throws(() => validateFiscales(b), /inválido/);
    assert.deepEqual(validateTimbrar({ invoice_id: '446794000021109021', confirmar: true, metodo_pago: 'PUE', forma_pago: '03' }), { invoice_id: '446794000021109021', confirmar: true, metodo_pago: 'PUE', forma_pago: '03' });
    const calls = [];
    const s = new CfdiService('1', { api: { request: async (...a) => { calls.push(a); return { bloqueantes: [] }; } } });
    await s.preparar('446794000021109021', { uso_cfdi: 'G03' });
    await s.catalogosFiscales();
    assert.deepEqual(calls[0][2].params, { uso_cfdi: 'G03' });
    assert.equal(calls[1][1], '/cfdi/catalogos-fiscales');
});

test('datos fiscales: tipo de receptor y sus datos', () => {
    assert.deepEqual(validateFiscales({ tipo_receptor: 'nacional', rfc: 'css090223uy4', cp: '06600' }), { tipo_receptor: 'nacional', rfc: 'CSS090223UY4', cp: '06600' });
    assert.deepEqual(validateFiscales({ tipo_receptor: 'extranjero', residencia_fiscal: 'usa', num_reg_id_trib: 'Ab-12 3' }), { tipo_receptor: 'extranjero', residencia_fiscal: 'USA', num_reg_id_trib: 'Ab-12 3' });
    for (const b of [{ tipo_receptor: 'Nacional' }, { tipo_receptor: 'otro' }, { rfc: 'ABC' }, { cp: '1234' }, { residencia_fiscal: 'US' }, { num_reg_id_trib: 'x'.repeat(41) }]) assert.throws(() => validateFiscales(b), /inválido/);
});

test('vistas previas en PDF/XML: división, agrupado y complementos', async () => {
    const { default: ArchivoService } = await import('../services/ArchivoService.js');
    const pedidas = [];
    const http = { request: async cfg => { pedidas.push(cfg); return { data: Buffer.from(cfg.params.formato === 'xml' || cfg.data?.formato === 'xml' ? '<x/>' : '%PDF'), headers: { 'content-type': (cfg.params.formato === 'xml' || cfg.data?.formato === 'xml') ? 'application/xml' : 'application/pdf', 'x-archivo-fuente': 'plantilla:wsComPagoPDF_VP_v40_AvaFirm' } }; } };
    const a = new ArchivoService('636939444', { http, config: { get: async () => ({ endpoint: 'https://x/api', token: 't' }) } });
    const d = await a.borradorDivision({ invoice_id: '1', agrupar: 'concepto', parte: 2 }, 'xml');
    assert.equal(pedidas[0].method, 'post'); assert.equal(pedidas[0].url, 'https://x/api/cfdi/preparar-division');
    assert.deepEqual(pedidas[0].data, { invoice_id: '1', agrupar: 'concepto', borrador: true, parte: 2, formato: 'xml' });
    assert.equal(d.contentType, 'application/xml; charset=utf-8');
    await a.borradorAgrupado({ invoice_ids: ['1', '2'], consolidar: true, moneda: 'mxn' }, 'pdf');
    assert.deepEqual(pedidas[1].data, { invoice_ids: ['1', '2'], consolidar: true, moneda: 'mxn', borrador: true, formato: 'pdf' });
    const c = await a.borradorComplemento('183', 'pdf', { complemento: '2', tc_fuente: 'banxico' });
    assert.equal(pedidas[2].method, 'get'); assert.equal(pedidas[2].url, 'https://x/api/cfdi/complemento/preparar/183');
    assert.deepEqual(pedidas[2].params, { tc_fuente: 'banxico', borrador: '1', formato: 'pdf', complemento: 2, token: 't' });
    assert.equal(c.fuente, 'plantilla:wsComPagoPDF_VP_v40_AvaFirm');
    await a.borradorComplementoManual('183', { documentos: [{ cfdi_id: 5, importe: 10 }] }, 'xml');
    assert.deepEqual(pedidas[3].data, { documentos: [{ cfdi_id: 5, importe: 10 }], borrador: true, complemento: 1, formato: 'xml' });
    await assert.rejects(a.borradorDivision({ invoice_id: '1', agrupar: 'concepto', parte: 0 }), /parte/);
    await assert.rejects(a.borradorComplemento('183', 'json'), /Formato/);
    await assert.rejects(a.borradorComplemento('x', 'pdf'), /pago/);
    // 422 con bloqueantes: van dentro del mensaje.
    const mal = new ArchivoService('636939444', { http: { request: async () => { throw { response: { status: 422, data: Buffer.from(JSON.stringify({ error: 'No se puede', bloqueantes: ['Falta RFC'], detalle: { message: 'CFDI40147' } })) } }; } }, config: { get: async () => ({ endpoint: 'https://x', token: 't' }) } });
    await assert.rejects(mal.borradorAgrupado({ invoice_ids: ['1', '2'] }), e => e.status === 422 && e.message === 'No se puede · Falta RFC · CFDI40147');
});
