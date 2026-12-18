/**
 * «Documentos por firmar» de José Garrido, en el Inicio del panel.
 *
 * Lo pidió la gerencia el 18-12-2026: hay papeles que llevan la firma del
 * representante legal —la difusión del mapa de riesgos, la matriz IPER, el
 * plan de emergencia, además de contratos y anexos— y José no entra a
 * Personas. Lo que le falta firmar tiene que salirle donde ya entra, en la
 * portada del panel, y tiene que poder firmarlo ahí mismo.
 *
 * Es el mismo camino que el de la prevencionista (src/prevencion.js), con las
 * mismas tres reglas:
 *
 *  - **Solo las cuentas de FIRMA_EMPRESA_USUARIOS** (wrangler.jsonc): José, y
 *    Joaquín, que firma por él en un caso extremo. A los demás la sección no
 *    les aparece y el servidor les niega firmar por acá.
 *  - **Nunca sola.** El trazo se dibuja una vez y queda en su cuenta, pero en
 *    cada pasada él elige qué documentos firma y lo confirma. Sin esa
 *    confirmación no se pone nada.
 *  - **Queda la huella del acto**: cada firma pasa por `docs.firmar`, la misma
 *    que usa «Por firmar por la empresa» en Personas, con la cuenta, la hora
 *    del servidor, desde dónde y el hash del documento.
 *
 * El nombre y el RUT bajo la firma son los del representante legal
 * (`datos_empresa`), igual que cuando se firma desde Personas: quien firma por
 * la empresa la obliga a nombre de ella. Qué cuenta la puso queda en `quien`.
 */

import { buscar, primero, insertar, actualizar, anotar } from './datos.js';
import * as docs from './documentos.js';

const CARGO = 'Representante legal';

export const quienesFirman = (env) => String(env.FIRMA_EMPRESA_USUARIOS || '').split(',')
  .map((u) => u.trim().toLowerCase()).filter(Boolean);

export const puedeFirmar = (env, usuario) =>
  quienesFirman(env).includes(String(usuario || '').toLowerCase());

/** La firma guardada de la cuenta, null si no tiene, undefined si falta la
 *  tabla (la migración de la prevencionista, 20261214140000). */
async function miFirma(env, usuario) {
  try {
    return await primero(env, 'firmas_guardadas?select=usuario,imagen,nombre,cargo,actualizada_en'
      + `&usuario=eq.${encodeURIComponent(usuario)}`);
  } catch {
    return undefined;
  }
}

async function representante(env) {
  const filas = await buscar(env,
    'datos_empresa?select=codigo,valor&codigo=in.(representante,representante_rut)');
  const de = (c) => filas.find((f) => f.codigo === c)?.valor || null;
  return { nombre: de('representante'), rut: de('representante_rut') };
}

/** Lo que ve la portada: si le toca, su firma guardada y lo pendiente. */
export async function resumen(env, usuario) {
  if (!puedeFirmar(env, usuario)) return { visible: false };
  const [firma, documentos, rep] = await Promise.all([
    miFirma(env, usuario), docs.porFirmarEmpresa(env), representante(env),
  ]);
  return {
    visible: true,
    lista: firma !== undefined,
    firma: firma ? { imagen: firma.imagen, actualizada_en: firma.actualizada_en } : null,
    representante: rep,
    documentos,
  };
}

/** Guarda o reemplaza el trazo. Reemplazarlo no toca lo ya firmado: cada
 *  firma puesta guarda su propia copia de la imagen. */
export async function guardarFirma(env, usuario, cuerpo) {
  if (!puedeFirmar(env, usuario)) {
    return { error: 'Esta cuenta no firma por la empresa', status: 403 };
  }
  const img = docs.revisarImagen(cuerpo?.imagen);
  if (img.error) return { error: img.error, status: 400 };
  const ya = await miFirma(env, usuario);
  if (ya === undefined) {
    return { error: 'Falta aplicar la migración 20261214140000_firma_prevencionista.sql '
                    + 'en Supabase: es la que crea donde se guardan las firmas.', status: 503 };
  }
  const cuenta = await primero(env,
    `usuarios?select=nombre&usuario=eq.${encodeURIComponent(usuario)}`);
  const fila = { imagen: img.imagen, nombre: cuenta?.nombre || usuario, rut: null,
                 cargo: CARGO, actualizada_en: new Date().toISOString() };
  if (ya) {
    await actualizar(env, `firmas_guardadas?usuario=eq.${encodeURIComponent(usuario)}`, fila);
  } else {
    await insertar(env, 'firmas_guardadas', { usuario, ...fila });
  }
  await anotar(env, usuario, 'firma_guardada', null,
    ya ? 'reemplazó su firma de la empresa' : 'guardó su firma de la empresa', fila.nombre);
  return { ok: true, firma: { imagen: fila.imagen, actualizada_en: fila.actualizada_en } };
}

/**
 * Firma por la empresa los documentos elegidos, con la firma guardada.
 *
 * Solo los que de verdad están esperando esa firma: un id escrito a mano que
 * no esté en la lista se rechaza, no se firma. Cada uno se firma por separado,
 * así que si uno falla (lo anularon recién, por ejemplo) los demás quedan
 * firmados y la respuesta dice cuál no.
 */
export async function firmar(env, request, usuario, cuerpo) {
  if (!puedeFirmar(env, usuario)) {
    return { error: 'Esta cuenta no firma por la empresa', status: 403 };
  }
  if (cuerpo?.confirmo_firma !== true) return { error: 'Falta confirmar la firma', status: 400 };
  const firma = await miFirma(env, usuario);
  if (!firma) return { error: 'Primero guarde su firma: se dibuja una vez.', status: 409 };

  const pedidos = Array.isArray(cuerpo?.ids)
    ? [...new Set(cuerpo.ids.map(Number).filter(Number.isInteger))] : [];
  if (!pedidos.length) return { error: 'No marcó ningún documento', status: 400 };

  const pendientes = new Map((await docs.porFirmarEmpresa(env)).map((d) => [d.id, d]));
  const rep = await representante(env);
  const firmados = [];
  const fallidos = [];
  for (const id of pedidos) {
    const d = pendientes.get(id);
    if (!d) { fallidos.push({ id, error: 'Ya no está esperando la firma de la empresa' }); continue; }
    const r = await docs.firmar(env, request, id, {
      // «panel»: la tabla solo acepta panel o asistencia, y el Inicio es el panel.
      rol: 'empleador', origen: 'panel', quien: usuario,
      nombre: rep.nombre || firma.nombre, rut: rep.rut,
    }, { imagen: firma.imagen, leido: true });
    if (r.error) fallidos.push({ id, numero: d.numero, error: r.error });
    else firmados.push({ id, numero: d.numero, completo: r.completo });
  }
  if (firmados.length) {
    await anotar(env, usuario, 'documento_generado', null, 'firmó por la empresa desde el Inicio',
      `${firmados.length} documento${firmados.length === 1 ? '' : 's'}: `
      + firmados.map((f) => f.numero).join(', '));
  }
  return { ok: true, firmados, fallidos };
}

/** La fila con el PDF, solo si el documento está en su lista. */
export async function filaArchivo(env, usuario, id) {
  if (!puedeFirmar(env, usuario)) return null;
  const pendientes = await docs.porFirmarEmpresa(env);
  if (!pendientes.some((d) => d.id === Number(id))) return null;
  return primero(env, 'documentos_generados'
    + `?select=archivo_ruta,archivo_tipo,archivo_nombre&id=eq.${Number(id)}`);
}
