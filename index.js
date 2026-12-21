"use strict";
// Función del proyecto CFDI (Catalyst). Todo pasa por ReportesSandbox (proveedor `aptus`), que llama a la
// API v2 de facturación en MODO PRUEBA. Esta función no recibe credenciales del PAC ni escribe en Books
// (ReportesSandbox adjunta los archivos en Books y, con /pagos/registrar, crea el pago en Books).
// Timbrar, complementar y cancelar exigen `confirmar: true`.
import express from 'express';
import dotenv from 'dotenv';
import CfdiService from './services/CfdiService.js';
import ArchivoService from './services/ArchivoService.js';
import RegistrarPagoService from './services/RegistrarPagoService.js';
import { registerCatalogRoutes } from './core/catalogs.js';
import { sendError } from './core/http.js';
import { usarPase } from './core/pase.js';

dotenv.config();

const app = express();
app.use(express.json());
// "Entrar con Zoho": verifica el pase (X-Aptus-Pase) y expone GET /:org/auth/yo. Modo por APTUS_AUTH_MODO (observar por omisión).
usarPase(app, { funcion: 'aptus_cfdi_services' });

const route = (internalMessage, handler, status = 200) => async (req, res) => {
    try { return res.status(status).json(await handler(req)); }
    catch (error) { return sendError(res, error, internalMessage); }
};
const archivo = (internalMessage, handler) => async (req, res) => {
    try {
        const f = await handler(req);
        if (f.fuente) res.set('X-Archivo-Fuente', f.fuente);
        res.set({ 'Content-Type': f.contentType, 'Content-Disposition': `${req.query.descargar === '1' ? 'attachment' : 'inline'}; filename="${f.filename}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.send(f.body);
    } catch (error) { return sendError(res, error, internalMessage); }
};
const cfdi = req => new CfdiService(req.params.organizationId, { req });
const archivos = req => new ArchivoService(req.params.organizationId, { req });
const pagos = req => new RegistrarPagoService(req.params.organizationId, { req });

// ── Lecturas ─────────────────────────────────────────────────────────────────
app.get('/:organizationId/cfdi/proveedor', route('Error interno consultando el proveedor de CFDI.', req => cfdi(req).proveedor()));
app.get('/:organizationId/cfdi/catalogos-fiscales', route('Error interno consultando los catálogos fiscales.', req => cfdi(req).catalogosFiscales()));
app.get('/:organizationId/cfdi/pendientes', route('Error interno consultando las facturas por timbrar.', req => cfdi(req).pendientes(req.query)));
app.get('/:organizationId/cfdi/preparar/:invoiceId', route('Error interno preparando el CFDI.', req => cfdi(req).preparar(req.params.invoiceId, req.query)));
app.get('/:organizationId/cfdi/preparar/:invoiceId/borrador', archivo('Error interno generando la vista previa.', req => archivos(req).borrador(req.params.invoiceId, req.query.formato || 'pdf', req.query)));
app.get('/:organizationId/cfdi/complemento/preparar/:paymentId/borrador', archivo('Error interno generando la vista previa del complemento.', req => archivos(req).borradorComplemento(req.params.paymentId, req.query.formato || 'pdf', req.query)));
app.get('/:organizationId/cfdi/complemento/preparar/:paymentId', route('Error interno preparando el complemento.', req => cfdi(req).prepararComplemento(req.params.paymentId, req.query)));
app.get('/:organizationId/pagos-por-complementar', route('Error interno consultando los pagos.', req => cfdi(req).pagos()));
app.get('/:organizationId/cfdi', route('Error interno consultando los CFDI.', req => cfdi(req).lista(req.query)));
app.get('/:organizationId/cfdi/adjuntos-pendientes', route('Error interno consultando los adjuntos pendientes.', req => cfdi(req).adjuntosPendientes()));
app.get('/:organizationId/cfdi/:cfdiId', route('Error interno consultando el CFDI.', req => cfdi(req).get(req.params.cfdiId, req.query)));
app.get('/:organizationId/cfdi/:cfdiId/sustituir', route('Error interno preparando el sustituto.', req => cfdi(req).vistaSustituto(req.params.cfdiId, req.query)));
app.get('/:organizationId/clientes/:clienteId/razones-sociales', route('Error interno consultando las razones sociales.', req => cfdi(req).razonesSociales(req.params.clienteId, req.query)));
app.get('/:organizationId/cfdi/:cfdiId/cancelable', route('Error interno revisando la cancelación.', req => cfdi(req).cancelable(req.params.cfdiId, req.query)));
app.get('/:organizationId/cfdi/:cfdiId/estatus', route('Error interno consultando el estatus.', req => cfdi(req).estatus(req.params.cfdiId)));
app.get('/:organizationId/cfdi/:cfdiId/quitar-prueba', route('Error interno revisando si se puede quitar el CFDI de prueba.', req => cfdi(req).revisarQuitarPrueba(req.params.cfdiId)));
app.get('/:organizationId/cfdi/:cfdiId/adjuntos', route('Error interno consultando los adjuntos.', req => cfdi(req).adjuntos(req.params.cfdiId)));
app.get('/:organizationId/cfdi/:cfdiId/:archivo', archivo('Error interno descargando el archivo.', req => archivos(req).cfdi(req.params.cfdiId, req.params.archivo, req.query)));

// Vistas previas por POST (no timbran ni escriben): llevan listas en el cuerpo.
app.post('/:organizationId/cfdi/preparar-division', route('Error interno preparando la división.', req => cfdi(req).prepararDivision(req.body)));
app.post('/:organizationId/cfdi/preparar-agrupado', route('Error interno preparando el agrupado.', req => cfdi(req).prepararAgrupado(req.body)));
app.post('/:organizationId/cfdi/complemento/preparar/:paymentId', route('Error interno preparando el complemento.', req => cfdi(req).prepararComplementoManual(req.params.paymentId, req.body)));

// Vistas previas en PDF o XML (borrador sin timbrar; no consumen la llave ni escriben). ?formato=pdf|xml
app.post('/:organizationId/cfdi/preparar-division/borrador', archivo('Error interno generando la vista previa.', req => archivos(req).borradorDivision(req.body, req.query.formato || 'pdf')));
app.post('/:organizationId/cfdi/preparar-agrupado/borrador', archivo('Error interno generando la vista previa.', req => archivos(req).borradorAgrupado(req.body, req.query.formato || 'pdf')));
app.post('/:organizationId/cfdi/complemento/preparar/:paymentId/borrador', archivo('Error interno generando la vista previa del complemento.', req => archivos(req).borradorComplementoManual(req.params.paymentId, req.body, req.query.formato || 'pdf')));

// ── Escrituras (modo prueba) ─────────────────────────────────────────────────
app.post('/:organizationId/cfdi/timbrar', route('Error interno timbrando.', req => cfdi(req).timbrar(req.body), 202));
app.post('/:organizationId/cfdi/complemento', route('Error interno timbrando el complemento.', req => cfdi(req).complemento(req.body), 202));
app.post('/:organizationId/cfdi/:cfdiId/sustituir', route('Error interno timbrando el sustituto.', req => cfdi(req).sustituir(req.params.cfdiId, req.body), 202));
app.post('/:organizationId/cfdi/:cfdiId/adjuntar', route('Error interno subiendo los adjuntos a Books.', req => cfdi(req).adjuntar(req.params.cfdiId, req.body)));
app.delete('/:organizationId/cfdi/:cfdiId/adjuntos', route('Error interno quitando los adjuntos de Books.', req => cfdi(req).borrarAdjuntos(req.params.cfdiId, req.body)));
// Quita un CFDI de PRUEBA que el SAT no tiene (sin cancelación); ReportesSandbox revalida y responde 409 si no procede.
app.post('/:organizationId/cfdi/:cfdiId/quitar-prueba', route('Error interno quitando el CFDI de prueba.', req => cfdi(req).quitarPrueba(req.params.cfdiId, req.body)));
app.post('/:organizationId/cfdi/:cfdiId/cancelar', route('Error interno cancelando.', req => cfdi(req).cancelar(req.params.cfdiId, req.body)));

// ── Registrar un pago en Books y timbrar su complemento (ReportesSandbox hace ambas cosas) ──
app.get('/:organizationId/pagos/opciones', route('Error interno consultando las opciones del pago.', req => pagos(req).opciones(req.query)));
app.get('/:organizationId/pagos/operacion/:operacionId', route('Error interno consultando la operación del pago.', req => pagos(req).operacion(req.params.operacionId)));
app.get('/:organizationId/pagos/tipo-cambio', route('Error interno consultando el tipo de cambio.', req => pagos(req).tipoCambio(req.query)));
app.post('/:organizationId/pagos/preparar/borrador', archivo('Error interno generando la vista previa del complemento.', req => archivos(req).borradorPago(req.body, req.query.formato || 'pdf')));
app.post('/:organizationId/pagos/preparar', route('Error interno preparando el pago.', req => pagos(req).preparar(req.body)));
app.post('/:organizationId/pagos/registrar', route('Error interno registrando el pago.', req => pagos(req).registrar(req.body), 202));
app.get('/:organizationId/pagos/operaciones', route('Error interno consultando las operaciones de pago.', req => pagos(req).operaciones(req.query)));
app.post('/:organizationId/pagos/operacion/:operacionId/:accion', route('Error interno en la operación del pago.', req => pagos(req).accion(req.params.operacionId, req.params.accion, req.body)));

// ── Catálogos de apoyo ──
export const CATALOGS = { clientes: [] };
registerCatalogRoutes(app, CATALOGS);

app.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada en aptus_cfdi_services.' }));

export default app;
