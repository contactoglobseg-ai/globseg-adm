/**
 * Documentos de prevención de riesgos: se sube el PDF y se manda a firmar.
 *
 * El caso que lo trajo: la prevencionista tiene que entregar el IRL —el
 * derecho a saber del DS 40 art. 21— a todo un turno, y que cada uno lo firme.
 * Hoy eso es un papel que se pasea en una carpeta y vuelve a medio firmar.
 *
 * El ciclo, que es lo que explica el resto del archivo:
 *
 *   1. La prevencionista elige el tipo de papel (IRL, RIOHS, entrega de EPP,
 *      charla, procedimiento de trabajo seguro, Ley Karin), **sube el PDF que
 *      ya tiene hecho** y marca a quiénes se lo manda.
 *   2. Se guarda **un** archivo y se crea **un documento por persona**, todos
 *      apuntando a él. El IRL se firma de a uno por ley; lo que se comparte es
 *      el papel, no la firma.
 *   3. Cada trabajador lo ve al entrar a marcar turno, lo lee hoja por hoja en
 *      el teléfono y firma con el dedo. Eso ya lo hace `documentos.js`: acá no
 *      se reescribió ni la firma ni la anulación.
 *   4. La copia sellada lleva la firma al pie de **todas las hojas**, que es lo
 *      que en papel se visa una por una, y una hoja final con el registro.
 *      Eso lo arma la pantalla, porque el PDF es una impresión y no el
 *      registro: el registro es el archivo original más las firmas.
 *
 * Tres cosas que este módulo se niega a hacer:
 *
 *  - **No acepta nada que no sea PDF.** Una foto no tiene hojas, y lo que el
 *    gerente pidió es la firma en todas. Un JPG entraría y después no se
 *    podría sellar, que es peor que rechazarlo ahora.
 *  - **No borra el archivo al anular un documento.** Es de los otros once del
 *    envío. El archivo suelto solo se puede sacar cuando se anula el envío
 *    entero, y eso todavía no existe: hoy queda ocupando espacio, que es más
 *    barato que dejar a once personas con un documento firmado sin su papel.
 *  - **No manda correos.** El trabajador lo ve donde ya entra todos los días.
 */

import { buscar, primero, insertar, actualizar, borrar, anotar } from './datos.js';
import { siguientesNumeros, revisarImagen } from './documentos.js';
import * as arch from './archivos.js';

export const MIGRACION = '20261102190000_prevencion.sql';

/** La plantilla que sirve de molde a todos éstos. Una sola: lo que cambia
 *  entre un IRL y una entrega de EPP es el tipo con que se archiva, no la
 *  forma del documento. */
export const PLANTILLA = 'prevencion_archivo';

/** De qué grupo de `tipos_documento` sale el catálogo. */
const GRUPO = 'prevencion';

/**
 * Contratos y anexos que ya están en PDF, mandados desde esta misma pantalla.
 *
 * Los pidió la gerencia el 30-11-2026: tener el contrato hecho en Word,
 * subirlo y que lo firmen el trabajador desde su teléfono y la empresa (José
 * Garrido, o Joaquín por él) desde «Por firmar por la empresa». Usan otra
 * plantilla, `archivo_con_empresa`, que es igual a la de prevención pero con
 * dos firmantes: así la firma de la empresa, el estado «firmado» solo cuando
 * están las dos, y la lista de José salen solos de lo que ya existía.
 *
 * Las dos firmas van **al pie de cada hoja**, una al lado de la otra. Los
 * lugares marcados de la biblioteca son para una sola firma, la del
 * trabajador, así que en estos no se usan.
 */
export const PLANTILLA_EMPRESA = 'archivo_con_empresa';
export const MIGRACION_EMPRESA = '20261130150000_contrato_archivo_empresa.sql';
const TIPOS_CON_EMPRESA = ['contrato', 'anexo'];
export const llevaEmpresa = (codigo) => TIPOS_CON_EMPRESA.includes(codigo);

/**
 * La firma de la prevencionista, puesta antes de que el documento le llegue
 * al guardia.
 *
 * La pidió Karen Mura el 14-12-2026. En una difusión o una entrega de EPP ella
 * es quien entrega y explica, y el papel tiene que llevar su firma además de
 * la del trabajador. Es el mismo camino que ya usan contrato y anexo para la
 * firma de la empresa: otra plantilla, con dos firmantes, y «firmado» llega
 * solo cuando están las dos.
 *
 * Tres reglas, que son las que hacen que esto sea una firma y no un sello:
 *
 *  - **Solo las cuentas de FIRMA_PREVENCION_USUARIOS** (wrangler.jsonc). Otra
 *    cuenta con permiso de Documentos puede mandar a firmar, pero no firmar
 *    como ella.
 *  - **Nunca sola.** El trazo se guarda en su cuenta para no dibujarlo doce
 *    veces, pero en cada envío ella marca que firma y confirma «Firmar y
 *    enviar». Sin esa confirmación el envío sale sin su firma, como antes.
 *  - **Queda la huella del acto**: qué cuenta, a qué hora según el servidor,
 *    desde dónde y el hash del PDF, en la misma tabla que las demás firmas.
 */
export const PLANTILLA_RELATOR = 'prevencion_archivo_relator';
export const MIGRACION_RELATOR = '20261214140000_firma_prevencionista.sql';
export const ROL_RELATOR = 'prevencionista';

export const puedeFirmarComoPrevencionista = (env, usuario) =>
  String(env.FIRMA_PREVENCION_USUARIOS || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());

/**
 * Documentos de la empresa que firma José Garrido, sin trabajador.
 *
 * Los pidió la gerencia el 18-12-2026: el mapa de riesgos (MIPER), el
 * programa anual o un procedimiento no los firma ningún guardia sino el
 * representante legal. La prevencionista los manda desde la misma pantalla,
 * eligiendo «Para la firma de la empresa», y a José le aparecen en el Inicio
 * del panel junto con los contratos que ya esperaban su firma.
 *
 * Es **un solo documento** por envío, con `trabajador_id` en null. Si ella
 * marca su propia firma, va como «elaboró» con la misma regla de siempre
 * (confirmar en el momento), y el documento queda firmado cuando firma la
 * empresa.
 */
export const PLANTILLA_PARA_EMPRESA = 'prevencion_para_empresa';
export const PLANTILLA_PARA_EMPRESA_RELATOR = 'prevencion_para_empresa_relator';
export const MIGRACION_PARA_EMPRESA = '20261218120000_prevencion_para_empresa.sql';

/**
 * La prevencionista firma y además pide la firma de la empresa (18-12-2026).
 *
 * Al firmar —al mandar o después— Karen puede marcar «José Garrido también
 * debe firmar». El documento pasa a esta plantilla, con los tres firmantes, y
 * le aparece a José en el Inicio del panel. Solo se pide sobre documentos que
 * ya llevan la firma de ella: es «yo firmé, ahora firma la empresa».
 */
export const PLANTILLA_RELATOR_EMPRESA = 'prevencion_archivo_relator_empresa';
export const MIGRACION_RELATOR_EMPRESA = '20261218180000_prevencion_pide_empresa.sql';
const avisoPideEmpresa = () => `Falta aplicar la migración ${MIGRACION_RELATOR_EMPRESA} en `
  + 'Supabase para pedir la firma de la empresa.';

const avisoRelator = () => `Falta aplicar la migración ${MIGRACION_RELATOR} en Supabase `
  + 'para firmar como prevencionista. Mandar a firmar sin su firma sigue andando.';

/** La firma guardada de una cuenta, o null. Sin la migración, también null:
 *  la pantalla dice qué falta en vez de caerse. */
export async function miFirma(env, usuario) {
  try {
    return await primero(env, 'firmas_guardadas?select=usuario,imagen,nombre,rut,cargo,'
      + `actualizada_en&usuario=eq.${encodeURIComponent(String(usuario))}`);
  } catch {
    return undefined;            // la tabla no existe
  }
}

/** Lo que la pantalla necesita saber para mostrar la opción. */
/**
 * Vista previa (16-12-2026): las cuentas de VISTA_PREVENCION_USUARIOS ven
 * lo mismo que la prevencionista —el recuadro de la firma, la casilla, el
 * botón de los envíos ya mandados— pero desactivado. Sirve para explicarle
 * cómo se usa sin entrar con su cuenta. No reciben el trazo de su firma,
 * solo si ya la guardó, y el servidor les sigue negando firmar.
 */
const enVistaPrevia = (env, usuario) =>
  String(env.VISTA_PREVENCION_USUARIOS || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());

export async function estadoFirmaRelator(env, usuario) {
  if (!puedeFirmarComoPrevencionista(env, usuario)) {
    if (!enVistaPrevia(env, usuario)) return { puede: false };
    const quien = String(env.FIRMA_PREVENCION_USUARIOS || '').split(',')[0].trim();
    const suya = quien ? await miFirma(env, quien) : null;
    if (suya === undefined) return { puede: false, vista: true, lista: false, aviso: avisoRelator() };
    return { puede: false, vista: true, lista: true,
             firma_guardada: Boolean(suya), guardada_en: suya ? suya.actualizada_en : null };
  }
  const firma = await miFirma(env, usuario);
  if (firma === undefined) return { puede: true, lista: false, aviso: avisoRelator() };
  return { puede: true, lista: true, firma: firma || null };
}

/**
 * Guarda o reemplaza la firma de la cuenta. Reemplazarla no toca lo ya
 * firmado: cada firma puesta tiene su propia copia del trazo.
 */
export async function guardarMiFirma(env, usuario, cuerpo) {
  if (!puedeFirmarComoPrevencionista(env, usuario)) {
    return { error: 'Esta cuenta no firma como prevencionista', status: 403 };
  }
  const img = revisarImagen(cuerpo?.imagen);
  if (img.error) return { error: img.error, status: 400 };
  const nombre = limpio(cuerpo?.nombre, 160);
  if (!nombre) return { error: 'Escriba su nombre como va bajo la firma', status: 400 };
  const fila = {
    imagen: img.imagen, nombre,
    rut: limpio(cuerpo?.rut, 20),
    cargo: limpio(cuerpo?.cargo, 80) || 'Prevencionista de riesgos',
    actualizada_en: new Date().toISOString(),
  };
  const ya = await miFirma(env, usuario);
  if (ya === undefined) return { error: avisoRelator(), status: 503 };
  if (ya) {
    await actualizar(env, `firmas_guardadas?usuario=eq.${encodeURIComponent(usuario)}`, fila);
  } else {
    await insertar(env, 'firmas_guardadas', { usuario, ...fila });
  }
  await anotar(env, usuario, 'firma_guardada', null,
    ya ? 'reemplazó su firma de prevencionista' : 'guardó su firma de prevencionista', nombre);
  return { ok: true, firma: { usuario, ...fila } };
}

export async function tablasListas(env) {
  try {
    await buscar(env,
      `plantillas_documento?select=codigo,fuente&codigo=eq.${PLANTILLA}&limit=1`);
    await buscar(env, 'documentos_generados?select=envio_id&limit=1');
    return true;
  } catch {
    return false;
  }
}

export const avisoMigracion = () =>
  'Falta aplicar la migración ' + MIGRACION + ' en el SQL Editor de Supabase. '
  + 'Mandar documentos de prevención a firmar no está disponible hasta que se '
  + 'aplique; el resto de Documentos funciona igual. Ver COMO-APLICAR-MIGRACIONES.md.';

/**
 * Los papeles de prevención que se pueden mandar.
 *
 * Salen de `tipos_documento`, que ya los tiene con su base legal y su
 * vencimiento desde el 15-10. Por eso el IRL archivado **vence solo a los doce
 * meses** y vuelve a salir en las alertas de RRHH sin que nadie lo programe.
 */
export const tipos = async (env) => {
  const filas = await buscar(env, 'tipos_documento?select=codigo,nombre,base_legal,vence,meses_validez'
    + `&or=(grupo.eq.${GRUPO},codigo.in.(${TIPOS_CON_EMPRESA.join(',')}))&order=orden.asc`);
  // Los de prevención primero, que son los de todos los días; el contrato y el
  // anexo al final, marcados como que los firma también la empresa.
  return [...filas.filter((t) => !llevaEmpresa(t.codigo)),
          ...filas.filter((t) => llevaEmpresa(t.codigo)).map((t) => ({ ...t, firma_empresa: true }))];
};

/** A quiénes se les puede mandar: los que están trabajando hoy. */
export const destinatarios = (env) =>
  buscar(env, 'v_personal?select=id,nombre,rut,cargo,instalacion,instalacion_id'
    + '&activo=is.true&order=nombre.asc');

const limpio = (v, max = 200) => {
  const t = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  return t ? t.slice(0, max) : null;
};

/**
 * Manda el documento a firmar.
 *
 * `archivo` es `{ bytes, nombre }`. Todo lo demás llega en `datos`.
 */
export async function enviar(env, quien, { bytes, nombre }, datos, contexto = {}) {
  // ------------------------------------------------------------- el papel
  //
  // Dos caminos: un PDF que se sube ahora, o uno de la biblioteca. El segundo
  // es el que pidió el gerente —el IRL son 34 hojas y 5,5 MB, y subirlo cada
  // mes es el trámite que hace que no se mande—, y **no copia el archivo**:
  // apunta al mismo, igual que los doce documentos de un envío apuntan a uno.
  const guardadoId = Number(datos?.guardado_id) || null;
  let guardado = null;
  if (guardadoId) {
    // Sin la migración la tabla no existe y la consulta revienta con el error
    // crudo de Postgres. Acá se dice qué falta, que es lo que se puede hacer.
    try {
      guardado = await primero(env,
        `documentos_guardados?select=*&id=eq.${guardadoId}`);
    } catch {
      return { error: avisoGuardados(), status: 503 };
    }
    if (!guardado) return { error: 'Ese documento guardado no existe', status: 404 };
    if (!guardado.vigente) {
      return { error: 'Ese documento está dado de baja. Guarde la versión nueva y mándela '
                      + 'desde ahí.', status: 409 };
    }
  } else if (!bytes || !bytes.length) {
    return { error: 'No llegó ningún archivo', status: 400 };
  }

  let reconocido = { tipo: guardado?.archivo_tipo || 'application/pdf', ext: 'pdf' };
  if (!guardado) {
    if (bytes.length > arch.MAX_BYTES) {
      return { error: `El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`,
               status: 413 };
    }
    // Lo que el archivo es de verdad, por sus primeros bytes, no por lo que dijo
    // el navegador. Misma revisión que la de los documentos de RRHH.
    reconocido = arch.reconocer(bytes);
    if (!reconocido || reconocido.tipo !== 'application/pdf') {
      return { error: 'El documento tiene que ser un PDF. Una foto o una imagen no tiene '
                      + 'hojas donde poner la firma. Si lo tiene en Word, guárdelo como '
                      + 'PDF.', status: 415 };
    }
  }

  // -------------------------------------------------------------- el tipo
  // El del documento guardado manda si no se pidió otro: el IRL guardado ya
  // sabe que es un IRL, y volver a preguntarlo es una forma de equivocarse.
  const paraEmpresa = datos?.destino === 'empresa';
  let tituloEmpresa = null;
  let tipo;
  if (paraEmpresa) {
    // Lo que es se elige de la misma lista de la carpeta de la empresa: un
    // MIPER no es un tipo de documento de trabajador.
    const clase = limpio(datos?.clase, 40);
    if (!NOMBRE_CLASE[clase]) {
      return { error: 'Elija qué documento es: matriz de riesgos, programa anual, '
                      + 'procedimiento…', status: 400 };
    }
    tituloEmpresa = limpio(datos?.titulo, 200);
    if (!tituloEmpresa) {
      return { error: 'Escriba el título del documento, por ejemplo «Matriz de riesgos 2027 '
                      + '— Parque Domeyko». Es lo que José ve en su lista.', status: 400 };
    }
    tipo = { codigo: null, clase, nombre: NOMBRE_CLASE[clase], base_legal: null };
    const p = await primero(env, 'plantillas_documento?select=codigo'
      + `&codigo=eq.${PLANTILLA_PARA_EMPRESA}`);
    if (!p) {
      return { error: `Falta aplicar la migración ${MIGRACION_PARA_EMPRESA} en Supabase para `
                      + 'mandar documentos a la firma de la empresa.', status: 503 };
    }
  }
  const codigo = paraEmpresa ? null : (limpio(datos?.tipo, 40) || guardado?.tipo_documento || null);
  const lista = paraEmpresa ? [] : await tipos(env);
  if (!paraEmpresa) tipo = lista.find((t) => t.codigo === codigo);
  if (!tipo) {
    return { error: 'Elija qué documento de prevención es. Los que el sistema conoce son: '
                    + lista.map((t) => t.nombre).join(', ') + '.', status: 400 };
  }

  // -------------------------------------------------------- los que firman
  const pedidos = paraEmpresa ? [] : Array.isArray(datos?.trabajadores)
    ? [...new Set(datos.trabajadores.map((n) => Number(n)).filter(Number.isInteger))]
    : [];
  if (!paraEmpresa && !pedidos.length) return { error: 'No marcó a nadie', status: 400 };

  // Para la empresa hay un solo «destinatario», sin persona: el documento.
  const gente = paraEmpresa ? [{ id: null, nombre: tituloEmpresa, activo: true }]
    : await buscar(env,
      `trabajadores?select=id,nombre,rut,activo&id=in.(${pedidos.join(',')})`);
  const activos = gente.filter((t) => t.activo !== false);
  // Quién quedó fuera se dice con nombre, no se cuenta. Una persona que
  // desaparece del envío sin aviso es una persona que no firmó el IRL y nadie
  // se enteró hasta la fiscalización.
  const omitidos = [
    ...pedidos.filter((id) => !gente.some((t) => t.id === id))
              .map((id) => ({ id, motivo: 'no está en el registro' })),
    ...gente.filter((t) => t.activo === false)
            .map((t) => ({ id: t.id, nombre: t.nombre, motivo: 'está de baja' })),
  ];
  if (!activos.length) {
    return { error: 'Ninguna de las personas marcadas puede recibir el documento', status: 409,
             omitidos };
  }

  // ------------------------------------------------------------- el envío
  const envio = [...crypto.getRandomValues(new Uint8Array(12))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const nota = limpio(datos?.nota, 300);

  // El hash es de los bytes del PDF, no de un texto: acá no hay cuerpo que
  // resumir. Es lo que cada firma guarda, y lo que deja decir después que el
  // papel firmado es el mismo que está guardado.
  const ruta = guardado ? guardado.archivo_ruta : arch.rutaPrevencion(envio, 'pdf');
  const nombreArchivo = guardado
    ? (guardado.archivo_nombre || arch.nombreSeguro(guardado.nombre, 'pdf'))
    : arch.nombreSeguro(nombre || '', 'pdf');
  const hash = guardado ? guardado.cuerpo_hash : await arch.hashBytes(bytes);
  const paginas = guardado ? guardado.archivo_paginas
    : (Number.isInteger(Number(datos?.paginas)) && Number(datos.paginas) > 0
        ? Number(datos.paginas) : null);
  // **Congeladas al enviar.** Si mañana alguien mueve el recuadro de firma del
  // documento guardado, lo que ya se firmó tiene que seguir sellándose donde
  // se firmó. Mismo criterio que el cuerpo de un contrato.
  const conEmpresa = !paraEmpresa && llevaEmpresa(tipo.codigo);
  // También para contrato y anexo: con «firma_empresa» marcada, cada firma va
  // en su casilla. Sin puntos marcados sigue la franja al pie, como antes.
  const posiciones = guardado && Array.isArray(guardado.firmas) && guardado.firmas.length
    ? guardado.firmas : null;
  if (conEmpresa) {
    // Sin su migración la plantilla no existe y la inserción fallaría con un
    // error de llave foránea que no le dice nada a nadie.
    const p = await primero(env, `plantillas_documento?select=codigo&codigo=eq.${PLANTILLA_EMPRESA}`);
    if (!p) {
      return { error: `Falta aplicar la migración ${MIGRACION_EMPRESA} en Supabase para mandar `
                      + 'contratos a firmar desde acá.', status: 503 };
    }
  }

  // ------------------------------------------- la firma de la prevencionista
  //
  // Se revisa **antes** de subir nada: si falta algo, el envío no sale a
  // medias con unos documentos firmados por ella y otros no.
  const conRelator = datos?.firma_prevencionista === true;
  let firmaRelator = null;
  if (conRelator) {
    if (!puedeFirmarComoPrevencionista(env, quien)) {
      return { error: 'Esta cuenta no firma como prevencionista', status: 403 };
    }
    if (conEmpresa) {
      return { error: 'Contratos y anexos los firma la empresa, no la prevencionista. '
                      + 'Desmarque «Firmar como prevencionista».', status: 400 };
    }
    // La confirmación del momento, aparte de la casilla: es lo que dice que
    // ella firmó este envío y no que la firma se puso sola.
    if (datos?.confirmo_firma !== true) {
      return { error: 'Falta confirmar «Firmar y enviar»', status: 400 };
    }
    firmaRelator = await miFirma(env, quien);
    if (firmaRelator === undefined) return { error: avisoRelator(), status: 503 };
    if (!firmaRelator) {
      return { error: 'Primero guarde su firma: se dibuja una vez y se usa en cada envío '
                      + 'que usted confirme.', status: 409 };
    }
    const pr = paraEmpresa ? PLANTILLA_PARA_EMPRESA_RELATOR
      : datos?.pedir_empresa === true ? PLANTILLA_RELATOR_EMPRESA : PLANTILLA_RELATOR;
    const p = await primero(env, `plantillas_documento?select=codigo&codigo=eq.${pr}`);
    if (!p) {
      return { error: pr === PLANTILLA_RELATOR_EMPRESA ? avisoPideEmpresa() : avisoRelator(),
               status: 503 };
    }
  }
  // Pedir la firma de José va **con** la firma de ella, nunca suelto.
  const pideEmpresa = !paraEmpresa && conRelator && datos?.pedir_empresa === true;
  if (datos?.pedir_empresa === true && !pideEmpresa && !paraEmpresa) {
    return { error: 'La firma de la empresa se pide al firmar como prevencionista.', status: 400 };
  }

  if (!guardado) await arch.subir(env, ruta, bytes, reconocido.tipo);

  // El nombre de quien manda. Una consulta por envío, no por documento. Si no
  // se encuentra —una cuenta borrada, por ejemplo— va el nombre de usuario,
  // que es mejor que nada y nunca falta.
  let instructor = quien;
  try {
    const cuenta = await primero(env,
      `usuarios?select=nombre&usuario=eq.${encodeURIComponent(String(quien))}`);
    if (cuenta && cuenta.nombre) instructor = cuenta.nombre;
  } catch { /* el envío no se cae por el nombre del instructor */ }

  const numeros = await siguientesNumeros(env, activos.length);
  const filas = activos.map((t, i) => ({
    numero: numeros[i],
    plantilla: paraEmpresa
      ? (conRelator ? PLANTILLA_PARA_EMPRESA_RELATOR : PLANTILLA_PARA_EMPRESA)
      : conEmpresa ? PLANTILLA_EMPRESA
      : pideEmpresa ? PLANTILLA_RELATOR_EMPRESA : conRelator ? PLANTILLA_RELATOR : PLANTILLA,
    titulo: `${tipo.nombre} — ${t.nombre}`,
    trabajador_id: t.id,
    tipo_documento: tipo.codigo,
    envio_id: envio,
    firma_todas_hojas: true,
    archivo_ruta: ruta,
    archivo_nombre: nombreArchivo,
    archivo_tipo: reconocido.tipo,
    archivo_bytes: guardado ? guardado.archivo_bytes : bytes.length,
    archivo_paginas: paginas,
    // Las dos columnas de la biblioteca van **solo si hacen falta**, y por eso
    // se arma el objeto aparte: sin su migración esas columnas no existen y
    // mandarlas con null igual hace que PostgREST rechace el envío entero
    // («Could not find the 'firmas_posicion' column … in the schema cache»).
    // Un envío que sube el PDF en el momento no las necesita, así que sin la
    // migración mandar a firmar sigue andando, que es lo que esta pantalla
    // promete cuando dice que falta un archivo .sql.
    ...(guardado ? { guardado_id: guardado.id } : {}),
    ...(posiciones ? { firmas_posicion: posiciones } : {}),
    cuerpo: null,
    cuerpo_hash: hash,
    // Lo que se usó, tal como estaba ese día. La base legal se congela acá
    // porque es lo que la hoja de registro del PDF imprime, y el catálogo se
    // puede corregir el año que viene.
    datos: {
      tipo: tipo.codigo, tipo_nombre: tipo.nombre, base_legal: tipo.base_legal || null,
      ...(paraEmpresa ? { para_empresa: true, clase: tipo.clase, titulo: tituloEmpresa } : {}),
      archivo: nombreArchivo, paginas, nota,
      // Quién entregó el documento, con el nombre que tenía ese día. La hoja 11
      // del IRL lo pide impreso («DATOS INSTRUCTOR»), y se congela acá en vez
      // de leerse de la cuenta al imprimir: si mañana cambia el nombre de esa
      // cuenta, o la cuenta se da de baja, el documento tiene que seguir
      // diciendo quién lo entregó.
      instructor: instructor || null,
    },
    por_confirmar: null,
    creado_por: quien,
  }));

  let creados;
  try {
    creados = await insertar(env, 'documentos_generados', filas);
  } catch (e) {
    // Una migración pegada a medias: la tabla de la biblioteca quedó y las
    // columnas de `documentos_generados` no, o al revés. Pasa de verdad —en
    // este proyecto el SQL se pega a mano— y el error crudo de PostgREST no
    // le dice a nadie qué hacer. Lo que hay que hacer es volver a pegarla.
    if (guardado && /column/i.test(String(e && e.message))) {
      return { error: avisoGuardados(), status: 503 };
    }
    // Si no se pudo escribir ninguna fila, el archivo recién subido no lo
    // apunta nadie: se saca, o queda ocupando espacio para siempre. Es el
    // mismo orden que la subida de documentos de RRHH.
    //
    // **El de un documento guardado no se toca**: es de la biblioteca y de
    // todos los envíos anteriores, no de este envío que falló.
    if (!guardado) await arch.borrar(env, ruta).catch(() => {});
    throw e;
  }

  // Su firma en cada documento del envío, con el hash del PDF que cada uno
  // apunta. Una fila por documento, igual que la del trabajador: la copia
  // sellada de cada persona tiene que poder armarse sola.
  if (firmaRelator) {
    const ahora = new Date().toISOString();
    try {
      await insertar(env, 'firmas_documento', creados.map((d) => ({
        documento_id: d.id,
        rol: ROL_RELATOR,
        nombre: firmaRelator.nombre,
        rut: firmaRelator.rut || null,
        imagen: firmaRelator.imagen,
        cuerpo_hash: hash,
        firmado_en: ahora,
        origen: 'panel',
        quien,
        ip_huella: contexto.ip_huella || null,
        agente: contexto.agente || null,
      })));
    } catch (e) {
      // Sin su firma los documentos quedarían esperando una que nadie más
      // puede poner. Se anulan con el motivo dicho, y el error sube.
      await actualizar(env, `documentos_generados?envio_id=eq.${envio}`, {
        estado: 'anulado', anulado_por: quien, anulado_en: new Date().toISOString(),
        anulado_motivo: 'No se pudo registrar la firma de la prevencionista',
      }).catch(() => {});
      throw e;
    }
  }

  await anotar(env, quien, 'envio_prevencion', null, 'mandó a firmar un documento de prevención',
    `${tipo.nombre} · ${paraEmpresa ? `para la firma de la empresa: ${tituloEmpresa}`
      : `${activos.length} ${activos.length === 1 ? 'persona' : 'personas'}`}`
    + ` · ${nombreArchivo}`
    + (firmaRelator ? ` · firmado por ${firmaRelator.nombre} como prevencionista` : '')
    + (pideEmpresa ? ' · pidió la firma de la empresa' : '')
    + (omitidos.length ? ` · quedaron fuera: ${omitidos.map((o) => o.nombre || o.id).join(', ')}` : ''));

  return {
    envio_id: envio,
    tipo: tipo.codigo,
    tipo_nombre: tipo.nombre,
    enviados: creados.length,
    firmado_prevencionista: Boolean(firmaRelator),
    para_empresa: paraEmpresa,
    pidio_empresa: pideEmpresa,
    documentos: creados.map((d) => ({ id: d.id, numero: d.numero, titulo: d.titulo })),
    omitidos,
  };
}

/** Los envíos, con en qué va cada uno. */
export const listarEnvios = (env) =>
  buscar(env, 'v_envios_prevencion?select=*&order=creado_en.desc&limit=200');

/** Quiénes firmaron y quiénes no, de un envío. Es la pregunta que de verdad se
 *  le hace a esto antes de una fiscalización. */
export async function verEnvio(env, envioId) {
  const docs = await buscar(env, 'v_documentos_generados?select=*'
    + `&envio_id=eq.${encodeURIComponent(String(envioId).slice(0, 40))}`
    + '&order=trabajador.asc');
  // Quién de ellos ya lleva la firma de la prevencionista: la pantalla lo
  // muestra por fila y cuenta los que le faltan.
  if (!docs.length) return docs;
  const firmas = await buscar(env, `firmas_documento?select=documento_id,nombre,firmado_en`
    + `&rol=eq.${ROL_RELATOR}&documento_id=in.(${docs.map((d) => d.id).join(',')})`);
  const de = new Map(firmas.map((f) => [f.documento_id, f]));
  return docs.map((d) => ({ ...d, firma_prevencionista: de.get(d.id) || null }));
}

/**
 * Los documentos de cada trabajador: cuántos se le mandaron, cuántos firmó y
 * cuáles le faltan.
 *
 * Lo pidió la prevencionista el 17-12-2026. «Lo mandado a firmar» contesta
 * «¿quién falta en este envío?»; esto contesta la otra pregunta, la de la
 * fiscalización en terreno: «¿qué tiene firmado este guardia?», o «¿qué le
 * falta a la gente de esta instalación?».
 *
 * Solo cuenta lo que salió de Prevención (los que tienen `envio_id`). Los
 * anulados no cuentan como enviados: se anularon para mandar otro.
 * Sale la gente activa, que es la que hay que tener al día.
 *
 * No necesita migración: lee `documentos_generados` y `firmas_documento`.
 */
export async function documentosPorTrabajador(env, { trabajador, instalacion } = {}) {
  let personas = await destinatarios(env);
  if (instalacion) personas = personas.filter((p) => String(p.instalacion_id) === String(instalacion));
  if (trabajador) personas = personas.filter((p) => String(p.id) === String(trabajador));
  if (!personas.length) return [];

  const ids = personas.map((p) => Number(p.id)).filter(Boolean);
  // Con un filtro se piden solo los de esa gente; sin filtro, todos los
  // enviados (la lista de ids de toda la empresa haría la URL demasiado larga).
  const filtroGente = (instalacion || trabajador) ? `&trabajador_id=in.(${ids.join(',')})` : '';
  const docs = await todas(env, 'documentos_generados?select=id,numero,titulo,estado,'
    + 'trabajador_id,tipo_documento,archivo_nombre,creado_en,envio_id,documento_id'
    + '&envio_id=not.is.null&estado=neq.anulado' + filtroGente
    + '&order=creado_en.desc,id.desc');

  // Cuándo firmó el trabajador cada uno. De a 150 ids por pasada.
  const firmados = docs.filter((d) => d.estado === 'firmado').map((d) => d.id);
  const cuando = new Map();
  for (let i = 0; i < firmados.length; i += 150) {
    const filas = await buscar(env, 'firmas_documento?select=documento_id,firmado_en'
      + `&rol=eq.trabajador&documento_id=in.(${firmados.slice(i, i + 150).join(',')})`);
    for (const f of filas) cuando.set(f.documento_id, f.firmado_en);
  }

  const nombreTipo = new Map((await buscar(env, 'tipos_documento?select=codigo,nombre'))
    .map((t) => [t.codigo, t.nombre]));

  const dePersona = new Map(personas.map((p) => [Number(p.id), []]));
  for (const d of docs) {
    const lista = dePersona.get(Number(d.trabajador_id));
    if (!lista) continue; // alguien que ya no está activo, o de otra instalación
    lista.push({
      id: d.id, numero: d.numero, estado: d.estado,
      documento: nombreTipo.get(d.tipo_documento) || d.titulo || d.tipo_documento || '—',
      archivo: d.archivo_nombre, enviado_en: d.creado_en,
      firmado_en: cuando.get(d.id) || null, en_ficha: Boolean(d.documento_id),
    });
  }

  return personas.map((p) => {
    const documentos = dePersona.get(Number(p.id)) || [];
    const firmadosP = documentos.filter((d) => d.estado === 'firmado').length;
    return {
      id: p.id, nombre: p.nombre, rut: p.rut, cargo: p.cargo,
      instalacion: p.instalacion, instalacion_id: p.instalacion_id,
      enviados: documentos.length,
      firmados: firmadosP,
      pendientes: documentos.length - firmadosP,
      // Los que faltan primero: es lo que se viene a buscar.
      documentos: [...documentos.filter((d) => d.estado !== 'firmado'),
                   ...documentos.filter((d) => d.estado === 'firmado')],
    };
  });
}

/** Todas las filas, de a mil: Supabase corta cada respuesta en mil. */
async function todas(env, ruta) {
  const salida = [];
  for (let desde = 0; ; desde += 1000) {
    const filas = await buscar(env, `${ruta}&limit=1000&offset=${desde}`);
    salida.push(...filas);
    if (filas.length < 1000) return salida;
  }
}

/**
 * La prevencionista firma documentos de un envío que ya salió sin su firma:
 * los que los guardias ya firmaron y los que todavía no.
 *
 * Lo pidió la gerencia el 14-12-2026, el mismo día que «Firmar y enviar»,
 * para los envíos anteriores. Las mismas reglas: solo su cuenta, su firma
 * guardada, y confirmado en el momento.
 *
 * Su firma queda con la fecha de hoy, no con la del guardia: la hoja de
 * registro muestra las dos fechas tal como pasaron. Contratos y anexos
 * quedan fuera, porque esos los firma la empresa.
 */
export async function firmarEnvioComoPrevencionista(env, quien, envioId, cuerpo, contexto = {}) {
  if (!puedeFirmarComoPrevencionista(env, quien)) {
    return { error: 'Esta cuenta no firma como prevencionista', status: 403 };
  }
  if (cuerpo?.confirmo_firma !== true) return { error: 'Falta confirmar la firma', status: 400 };
  const firma = await miFirma(env, quien);
  if (firma === undefined) return { error: avisoRelator(), status: 503 };
  if (!firma) {
    return { error: 'Primero guarde su firma en «Mandar a firmar»: se dibuja una vez.', status: 409 };
  }
  const envio = String(envioId).slice(0, 40);
  const docs = (await buscar(env, 'documentos_generados?select=id,estado,plantilla,cuerpo_hash'
    + `&envio_id=eq.${encodeURIComponent(envio)}`))
    .filter((d) => d.estado !== 'anulado' && d.plantilla !== PLANTILLA_EMPRESA);
  if (!docs.length) return { error: 'En ese envío no hay documentos que firmar', status: 404 };
  const ya = new Set((await buscar(env, `firmas_documento?select=documento_id&rol=eq.${ROL_RELATOR}`
    + `&documento_id=in.(${docs.map((d) => d.id).join(',')})`)).map((f) => f.documento_id));
  const faltan = docs.filter((d) => !ya.has(d.id));
  const pide = cuerpo?.pedir_empresa === true;
  if (!faltan.length && !pide) {
    return { error: 'Ya firmó todos los documentos de este envío', status: 409 };
  }
  if (pide) {
    const p = await primero(env, 'plantillas_documento?select=codigo'
      + `&codigo=eq.${PLANTILLA_RELATOR_EMPRESA}`);
    if (!p) return { error: avisoPideEmpresa(), status: 503 };
  }

  const ahora = new Date().toISOString();
  if (faltan.length) await insertar(env, 'firmas_documento', faltan.map((d) => ({
    documento_id: d.id,
    rol: ROL_RELATOR,
    nombre: firma.nombre,
    rut: firma.rut || null,
    imagen: firma.imagen,
    cuerpo_hash: d.cuerpo_hash,
    firmado_en: ahora,
    origen: 'panel',
    quien,
    ip_huella: contexto.ip_huella || null,
    agente: contexto.agente || null,
  })));
  if (faltan.length) {
    await anotar(env, quien, 'envio_prevencion', null, 'firmó como prevencionista un envío ya mandado',
      `${faltan.length} documento${faltan.length === 1 ? '' : 's'} · envío ${envio}`);
  }
  const pedidos = pide ? await pedirEmpresaEn(env, quien, envio, docs) : 0;
  return { ok: true, firmados: faltan.length, pedidos_empresa: pedidos };
}

/**
 * Pasa los documentos del envío a esperar también la firma de la empresa.
 *
 * Todos llevan ya la firma de ella (se llama recién después de firmar). Lo que
 * estaba «firmado» —el guardia y ella ya firmaron— vuelve a «por firmar»,
 * porque ahora falta José; el guardia no lo vuelve a ver, porque su lista
 * salta lo que él ya firmó. Los contratos y anexos no se tocan: esos ya los
 * firma la empresa por su propia plantilla.
 */
async function pedirEmpresaEn(env, quien, envio, docs) {
  const cambian = docs.filter((d) => [PLANTILLA, PLANTILLA_RELATOR].includes(d.plantilla));
  if (!cambian.length) return 0;
  const ids = cambian.map((d) => d.id).join(',');
  await actualizar(env, `documentos_generados?id=in.(${ids})`,
    { plantilla: PLANTILLA_RELATOR_EMPRESA });
  const yaFirmados = cambian.filter((d) => d.estado === 'firmado').map((d) => d.id);
  if (yaFirmados.length) {
    await actualizar(env, `documentos_generados?id=in.(${yaFirmados.join(',')})`,
      { estado: 'por_firmar' });
  }
  await anotar(env, quien, 'envio_prevencion', null, 'pidió la firma de la empresa',
    `${cambian.length} documento${cambian.length === 1 ? '' : 's'} · envío ${envio}`);
  return cambian.length;
}

// =================================================== la carpeta de prevención
//
// Los papeles que **no son de nadie**: la matriz de riesgos, el programa anual,
// el acta del comité paritario, el plan de emergencia de un parque, lo que
// prescribe la mutual. Hasta hoy no tenían dónde ir, porque todo lo que el
// sistema guardaba colgaba de un trabajador.
//
// `instalacion_id` en null significa «de toda la empresa». Es el caso del
// RIOHS y del programa anual, y es la razón de que la columna sea nulable en
// vez de obligar a elegir un parque cualquiera.

export const MIGRACION_CARPETA = '20261103120000_carpeta_prevencion.sql';

/**
 * Qué puede subir, con su nombre y si ese papel suele vencer.
 *
 * `vence` no obliga a nada: solo hace que la pantalla proponga la fecha en vez
 * de dejarla en blanco. El MIPER y el programa se actualizan cada año; un acta
 * del comité no vence nunca, y pedirle una fecha de vencimiento sería pedirle
 * que invente una.
 *
 * Vive acá y no en la base por lo mismo que las clases de los estados de pago:
 * son nombres que cambian una vez al año. Lo que hace que la lista no se
 * quede corta es **`otro`**, que acepta cualquier papel con su título escrito
 * a mano.
 */
export const CLASES = [
  { codigo: 'miper', nombre: 'Matriz de riesgos (MIPER)', vence: true,
    nota: 'Identificación de peligros y evaluación de riesgos. Se actualiza al menos una vez al año.' },
  // Pedidos el 21-12-2026: el mapa de riesgos de cada instalación y el
  // registro de su difusión, también para la firma de José Garrido.
  { codigo: 'mapa_riesgos', nombre: 'Mapa de riesgos', vence: false, nota: null },
  { codigo: 'difusion_mapa_riesgos', nombre: 'Difusión Mapa de riesgos', vence: false, nota: null },
  { codigo: 'programa', nombre: 'Programa anual de prevención', vence: true, nota: null },
  { codigo: 'riohs', nombre: 'Reglamento Interno (RIOHS) vigente', vence: false,
    nota: 'El reglamento mismo. La constancia de que cada trabajador lo recibió se manda a firmar aparte.' },
  { codigo: 'comite_paritario', nombre: 'Acta del comité paritario', vence: false, nota: null },
  { codigo: 'plan_emergencia', nombre: 'Plan de emergencia y evacuación', vence: true, nota: null },
  { codigo: 'mutual', nombre: 'Informe o prescripción de la mutual', vence: false, nota: null },
  { codigo: 'investigacion', nombre: 'Investigación de accidente o incidente', vence: false, nota: null },
  { codigo: 'charla', nombre: 'Registro de charla o capacitación', vence: false, nota: null },
  { codigo: 'procedimiento', nombre: 'Procedimiento de trabajo seguro', vence: true, nota: null },
  { codigo: 'otro', nombre: 'Otro documento de prevención', vence: false, nota: null },
];

const NOMBRE_CLASE = Object.fromEntries(CLASES.map((c) => [c.codigo, c.nombre]));

export async function carpetaLista(env) {
  try {
    await buscar(env, 'v_documentos_prevencion?select=id&limit=1');
    return true;
  } catch {
    return false;
  }
}

export const avisoCarpeta = () =>
  'Falta aplicar la migración ' + MIGRACION_CARPETA + ' en el SQL Editor de Supabase. '
  + 'La carpeta de documentos de la empresa no está disponible hasta que se aplique; '
  + 'mandar a firmar y el resto de la pantalla funcionan igual. '
  + 'Ver COMO-APLICAR-MIGRACIONES.md.';

/** Lo que hay en la carpeta. Lo dado de baja no sale, salvo que se pida. */
export const carpeta = (env, { instalacion, incluirBajas } = {}) =>
  buscar(env, 'v_documentos_prevencion?select=*'
    + (incluirBajas ? '' : '&vigente=is.true')
    + (instalacion === 'empresa' ? '&instalacion_id=is.null'
       : instalacion ? `&instalacion_id=eq.${Number(instalacion)}` : '')
    + '&order=creado_en.desc&limit=300');

/** Guarda un papel en la carpeta. `archivo` es `{ bytes, nombre }`. */
export async function guardarEnCarpeta(env, quien, { bytes, nombre }, datos) {
  const clase = limpio(datos?.clase, 40);
  if (!NOMBRE_CLASE[clase]) {
    return { error: 'Elija qué documento es', status: 400 };
  }
  const titulo = limpio(datos?.titulo, 200);
  if (!titulo) {
    return { error: 'Escriba qué dice el documento. Con el título puesto, esta carpeta se '
                    + 'puede leer dentro de un año sin tener que abrir cada archivo.',
             status: 400 };
  }

  if (!bytes || !bytes.length) return { error: 'No llegó ningún archivo', status: 400 };
  if (bytes.length > arch.MAX_BYTES) {
    return { error: `El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`,
             status: 413 };
  }
  // Acá **sí se acepta una imagen**, al revés que el documento que se manda a
  // firmar: un acta del comité paritario suele llegar como la foto de una hoja
  // escrita a mano, y no hay nada que sellar al pie de sus hojas.
  const reconocido = arch.reconocer(bytes);
  if (!reconocido) {
    return { error: 'Ese archivo no es un PDF ni una imagen (JPG, PNG, WebP o HEIC). '
                    + 'Si es un Word o un Excel, guárdelo como PDF antes de subirlo.',
             status: 415 };
  }

  // La instalación es opcional: sin ella, el papel es de toda la empresa.
  let instalacionId = null;
  if (datos?.instalacion_id) {
    instalacionId = Number(datos.instalacion_id);
    const existe = await primero(env,
      `instalaciones?select=id&id=eq.${instalacionId}`);
    if (!existe) return { error: 'Esa instalación no existe', status: 404 };
  }

  const fecha = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const emision = fecha(datos?.fecha_emision);
  const vence = fecha(datos?.fecha_vencimiento);
  if (emision && vence && vence < emision) {
    return { error: 'La fecha de vencimiento es anterior a la de emisión', status: 400 };
  }

  const ruta = arch.rutaCarpetaPrevencion(reconocido.ext);
  await arch.subir(env, ruta, bytes, reconocido.tipo);

  let creado;
  try {
    [creado] = await insertar(env, 'documentos_prevencion', {
      clase,
      titulo,
      instalacion_id: instalacionId,
      fecha_emision: emision,
      fecha_vencimiento: vence,
      archivo_ruta: ruta,
      archivo_nombre: arch.nombreSeguro(nombre || '', reconocido.ext),
      archivo_tipo: reconocido.tipo,
      archivo_bytes: bytes.length,
      observacion: limpio(datos?.observacion, 500),
      creado_por: quien,
    });
  } catch (e) {
    // Si la fila no se pudo escribir, el archivo recién subido no lo apunta
    // nadie: se saca. Mismo orden que el envío y que los documentos de RRHH.
    await arch.borrar(env, ruta).catch(() => {});
    throw e;
  }

  await anotar(env, quien, 'documento_prevencion', creado.id, 'guardó un documento de prevención',
    `${NOMBRE_CLASE[clase]} · ${titulo}`);

  return { documento: creado };
}

/**
 * Lo da de baja. No lo borra.
 *
 * El MIPER del año pasado es el que estaba vigente cuando pasó lo que haya
 * pasado, y es justamente el que habría que mostrar. Por eso el archivo se
 * queda donde está: lo único que cambia es que deja de salir en la lista.
 */
export async function darDeBajaDeCarpeta(env, quien, id, motivo) {
  const d = await primero(env, `documentos_prevencion?select=*&id=eq.${Number(id)}`);
  if (!d) return { error: 'Ese documento no existe', status: 404 };
  if (!d.vigente) return { ok: true, ya_estaba: true };

  const razon = limpio(motivo, 300);
  await actualizar(env, `documentos_prevencion?id=eq.${d.id}`, { vigente: false });
  await anotar(env, quien, 'documento_prevencion', d.id, 'dio de baja un documento de prevención',
    `${NOMBRE_CLASE[d.clase] || d.clase} · ${d.titulo}${razon ? ' · ' + razon : ''}`);
  return { ok: true };
}

/** La fila cruda, para poder entregar el archivo. */
export const filaDeCarpeta = (env, id) =>
  primero(env, 'documentos_prevencion'
    + `?select=archivo_ruta,archivo_tipo,archivo_nombre&id=eq.${Number(id)}`);

/**
 * Lo que está venciendo, en una sola lista.
 *
 * Junta las dos mitades que hasta hoy había que mirar por separado: lo que
 * vence de **las personas** —la credencial OS-10, los exámenes, el IRL de cada
 * uno— y lo que vence de **la empresa** —el MIPER, el programa—. La
 * prevencionista persigue una sola lista, que es la diferencia entre revisarla
 * y no revisarla.
 *
 * Cada mitad cae en silencio si su migración no está: lo que no se puede leer
 * no sale, y la otra mitad se muestra igual.
 */
export async function porVencer(env) {
  const [personas, empresa] = await Promise.all([
    buscar(env, 'v_documentos?select=id,trabajador,tipo_nombre,fecha_vencimiento,'
      + 'estado,dias_para_vencer&tipo_grupo=in.(prevencion,salud)'
      + '&estado=in.(vencido,por_vencer)&trabajador_activo=is.true'
      + '&order=fecha_vencimiento.asc&limit=100').catch(() => []),
    buscar(env, 'v_documentos_prevencion?select=id,titulo,clase,instalacion,'
      + 'fecha_vencimiento,estado,dias_para_vencer'
      + '&estado=in.(vencido,por_vencer)&order=fecha_vencimiento.asc&limit=100')
      .catch(() => []),
  ]);
  return {
    personas,
    empresa: empresa.map((d) => ({ ...d, clase_nombre: NOMBRE_CLASE[d.clase] || d.clase })),
  };
}

// ============================================== la biblioteca de documentos
//
// Un documento que se sube una vez y se manda a firmar las veces que haga
// falta. Nació del IRL de la empresa: 34 hojas y 5,5 MB que la prevencionista
// tenía que volver a subir en cada envío.
//
// **El archivo no se copia.** Los documentos generados apuntan al mismo que
// guarda la biblioteca, igual que los doce de un envío apuntan a uno. Por eso
// un documento guardado **no se borra**: se da de baja, y su archivo se queda
// donde está mientras exista alguien que lo firmó.

export const MIGRACION_GUARDADOS = '20261109120000_documentos_guardados.sql';

export async function guardadosListos(env) {
  try {
    await buscar(env, 'v_documentos_guardados?select=id&limit=1');
    return true;
  } catch {
    return false;
  }
}

export const avisoGuardados = () =>
  'Falta aplicar la migración ' + MIGRACION_GUARDADOS + ' en el SQL Editor de Supabase. '
  + 'Guardar documentos para reenviarlos no está disponible hasta que se aplique; '
  + 'subir el PDF en cada envío sigue funcionando igual. '
  + 'Ver COMO-APLICAR-MIGRACIONES.md.';

/** La biblioteca. Lo dado de baja no sale, salvo que se pida. */
export const guardados = (env, { incluirBajas } = {}) =>
  buscar(env, 'v_documentos_guardados?select=*'
    + (incluirBajas ? '' : '&vigente=is.true')
    + '&order=nombre.asc&limit=200');

/**
 * Dónde va cada firma, revisado.
 *
 * Llega de la pantalla, así que se revisa entero: son las coordenadas con que
 * después se estampa una firma dentro de un documento, y una fuera de rango
 * dejaría el trazo colgando fuera de la hoja o encima del texto.
 *
 * `x` e `y` son la esquina superior izquierda, en proporción del tamaño de la
 * página y **medidas desde arriba**, como se ven en pantalla. El sellado las
 * da vuelta para pdf-lib, que mide desde abajo.
 */
/**
 * Qué puede ir en un punto marcado del documento.
 *
 * La firma es el trazo; los otros tres son datos que el sistema ya tiene
 * congelados en el documento y que hoy la oficina escribe a mano sobre el
 * papel impreso. **No hay huella**: el lector de los teléfonos no entrega la
 * imagen de la huella —no sale del chip seguro y ninguna API del navegador la
 * devuelve— y dibujar una inventada sería poner un dato falso dentro de un
 * documento firmado. Esa casilla se llena en terreno, en papel.
 */
// «firma_empresa» (04-12-2026): la casilla del empleador en un contrato o un
// anexo que se sube en PDF. Sin ella la firma de José Garrido salía solo en la
// franja de abajo, y el contrato quedaba con la raya «FIRMA EMPLEADOR» vacía.
// «firma_prevencion» (14-12-2026): la casilla de la prevencionista, en los
// documentos que ella firma antes de mandarlos.
export const TIPOS_PUNTO = ['firma', 'firma_empresa', 'firma_prevencion', 'nombre', 'rut',
  'fecha', 'instructor'];

export function revisarFirmas(valor, paginas) {
  if (valor === undefined || valor === null) return { firmas: null };
  if (!Array.isArray(valor)) return { error: 'Las posiciones de la firma llegaron mal' };
  if (valor.length > 20) {
    return { error: 'Son demasiados puntos de firma: ponga los que el documento pide' };
  }
  const firmas = [];
  for (const f of valor) {
    const pagina = Number(f?.pagina);
    if (!Number.isInteger(pagina) || pagina < 1) {
      return { error: 'Cada punto de firma tiene que decir en qué hoja va' };
    }
    if (paginas && pagina > paginas) {
      return { error: `El documento tiene ${paginas} ${paginas === 1 ? 'hoja' : 'hojas'} y `
                      + `se marcó una firma en la ${pagina}` };
    }
    const num = (v, pordefecto) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : pordefecto;
    };
    // Qué va en ese lugar. El documento del gerente tiene una línea con tres
    // casillas —Nombre, RUT, Firma del Trabajador— y una cuarta con la fecha,
    // así que un punto no siempre es una firma. Lo que no se reconoce entra
    // como firma, que es lo que había antes de esto.
    const tipo = TIPOS_PUNTO.includes(f?.tipo) ? f.tipo : 'firma';
    const ancho = Math.min(0.6, Math.max(0.08, num(f?.ancho, 0.22)));
    const x = Math.min(1 - ancho, Math.max(0, num(f?.x, 0)));
    // El alto sale del ancho: una firma tiene su proporción y dejar que se
    // estire por separado solo permite deformarla.
    const y = Math.min(1, Math.max(0, num(f?.y, 0)));
    firmas.push({ tipo, pagina, x: redondear(x), y: redondear(y), ancho: redondear(ancho) });
  }
  // Ordenadas por hoja: así la pantalla y el PDF las recorren igual.
  firmas.sort((a, b) => a.pagina - b.pagina || a.y - b.y);
  return { firmas };
}

const redondear = (n) => Math.round(n * 10000) / 10000;

/** Guarda un documento en la biblioteca. `archivo` es `{ bytes, nombre }`. */
export async function guardarDocumento(env, quien, { bytes, nombre }, datos) {
  const titulo = limpio(datos?.nombre, 160);
  if (!titulo) {
    return { error: 'Póngale un nombre: es con lo que se va a elegir al mandarlo a firmar '
                    + '(por ejemplo «IRL GLOBSEG 2026»).', status: 400 };
  }

  const codigo = limpio(datos?.tipo, 40);
  const lista = await tipos(env);
  const tipo = lista.find((t) => t.codigo === codigo);
  if (!tipo) {
    return { error: 'Elija qué documento de prevención es. Los que el sistema conoce son: '
                    + lista.map((t) => t.nombre).join(', ') + '.', status: 400 };
  }

  if (!bytes || !bytes.length) return { error: 'No llegó ningún archivo', status: 400 };
  if (bytes.length > arch.MAX_BYTES) {
    return { error: `El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`,
             status: 413 };
  }
  const reconocido = arch.reconocer(bytes);
  if (!reconocido || reconocido.tipo !== 'application/pdf') {
    return { error: 'El documento tiene que ser un PDF. Si lo tiene en Word, ábralo y '
                    + 'guárdelo como PDF.', status: 415 };
  }

  const paginas = Number.isInteger(Number(datos?.paginas)) && Number(datos.paginas) > 0
    ? Number(datos.paginas) : null;
  const r = revisarFirmas(datos?.firmas, paginas);
  if (r.error) return { error: r.error, status: 400 };

  const ruta = arch.rutaBiblioteca(reconocido.ext);
  await arch.subir(env, ruta, bytes, reconocido.tipo);

  let creado;
  try {
    [creado] = await insertar(env, 'documentos_guardados', {
      tipo_documento: tipo.codigo,
      nombre: titulo,
      archivo_ruta: ruta,
      archivo_nombre: arch.nombreSeguro(nombre || titulo, 'pdf'),
      archivo_tipo: reconocido.tipo,
      archivo_bytes: bytes.length,
      archivo_paginas: paginas,
      cuerpo_hash: await arch.hashBytes(bytes),
      firmas: r.firmas || [],
      creado_por: quien,
    });
  } catch (e) {
    await arch.borrar(env, ruta).catch(() => {});
    throw e;
  }

  await anotar(env, quien, 'documento_guardado', creado.id, 'guardó un documento de prevención',
    `${tipo.nombre} · ${titulo}${paginas ? ` · ${paginas} hojas` : ''}`);
  return { documento: creado };
}

/**
 * Cambia el nombre, el tipo o dónde va la firma.
 *
 * **El archivo no se reemplaza acá.** Un PDF distinto es otro documento: lo ya
 * firmado quedaría apuntando a un papel que nadie leyó, y el hash de cada
 * firma dejaría de calzar. Para una versión nueva se guarda otro y se da de
 * baja el anterior.
 */
export async function editarGuardado(env, quien, id, cuerpo) {
  const d = await primero(env, `documentos_guardados?select=*&id=eq.${Number(id)}`);
  if (!d) return { error: 'Ese documento no existe', status: 404 };

  const campos = {};
  const detalle = [];

  if (cuerpo?.nombre !== undefined) {
    const titulo = limpio(cuerpo.nombre, 160);
    if (!titulo) return { error: 'El nombre no puede quedar vacío', status: 400 };
    if (titulo !== d.nombre) { campos.nombre = titulo; detalle.push(`nombre: «${d.nombre}» → «${titulo}»`); }
  }

  if (cuerpo?.tipo !== undefined) {
    const lista = await tipos(env);
    const tipo = lista.find((t) => t.codigo === limpio(cuerpo.tipo, 40));
    if (!tipo) return { error: 'Ese no es un documento de prevención que el sistema conozca', status: 400 };
    if (tipo.codigo !== d.tipo_documento) {
      campos.tipo_documento = tipo.codigo;
      detalle.push(`tipo: ${d.tipo_documento} → ${tipo.codigo}`);
    }
  }

  if (cuerpo?.firmas !== undefined) {
    const r = revisarFirmas(cuerpo.firmas, d.archivo_paginas);
    if (r.error) return { error: r.error, status: 400 };
    const antes = Array.isArray(d.firmas) ? d.firmas.length : 0;
    campos.firmas = r.firmas || [];
    if (JSON.stringify(campos.firmas) !== JSON.stringify(d.firmas || [])) {
      detalle.push(`dónde firma: ${antes} → ${campos.firmas.length} ${
        campos.firmas.length === 1 ? 'punto' : 'puntos'}`);
    }
  }

  if (!Object.keys(campos).length) return { documento: d, sin_cambios: true };

  campos.actualizado_por = quien;
  campos.actualizado_en = new Date().toISOString();
  const [guardado] = await actualizar(env, `documentos_guardados?id=eq.${d.id}`, campos);

  await anotar(env, quien, 'documento_guardado', d.id, 'corrigió un documento guardado',
    `${d.nombre}${detalle.length ? ' · ' + detalle.join(' · ') : ''}`);
  return { documento: guardado || { ...d, ...campos } };
}

/**
 * Lo da de baja. No lo borra, y **no toca su archivo**: lo están apuntando
 * todos los documentos que ya se firmaron con él.
 */
export async function darDeBajaGuardado(env, quien, id, motivo) {
  const d = await primero(env, `documentos_guardados?select=*&id=eq.${Number(id)}`);
  if (!d) return { error: 'Ese documento no existe', status: 404 };
  if (!d.vigente) return { ok: true, ya_estaba: true };

  await actualizar(env, `documentos_guardados?id=eq.${d.id}`,
    { vigente: false, actualizado_por: quien, actualizado_en: new Date().toISOString() });
  await anotar(env, quien, 'documento_guardado', d.id, 'dio de baja un documento guardado',
    `${d.nombre}${limpio(motivo, 200) ? ' · ' + limpio(motivo, 200) : ''}`);
  return { ok: true };
}

/** La fila cruda, para poder entregar el archivo. */
export const filaGuardada = (env, id) =>
  primero(env, 'documentos_guardados'
    + `?select=archivo_ruta,archivo_tipo,archivo_nombre&id=eq.${Number(id)}`);

/* ------------------------------------------------------------------
 * Firma guardada de la empresa (28-12-2026, pedido de José Garrido).
 *
 * José firma muchos documentos y dibujar la firma cada vez se le hacía
 * pesado. Guarda su trazo una vez, en la misma tabla que la prevencionista
 * (firmas_guardadas, una fila por cuenta), y después cada documento se
 * firma con un clic. Lo que hace valer cada firma no cambia: sigue haciendo
 * falta abrir el documento, marcar que lo leyó y presionar Firmar, y cada
 * documento guarda su propia copia del trazo, la huella y quién la puso.
 * Solo las cuentas de FIRMA_EMPRESA_USUARIOS pueden guardarla o usarla.
 * ------------------------------------------------------------------ */
export const firmaPorEmpresa = (env, usuario) =>
  String(env.FIRMA_EMPRESA_USUARIOS || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());

export async function estadoFirmaEmpresa(env, usuario) {
  if (!firmaPorEmpresa(env, usuario)) return { puede: false };
  const f = await miFirma(env, usuario);
  if (f === undefined) return { puede: true, lista: false };
  return { puede: true, lista: true,
           firma: f ? { imagen: f.imagen, actualizada_en: f.actualizada_en } : null };
}

export async function guardarFirmaEmpresa(env, usuario, nombre, cuerpo) {
  if (!firmaPorEmpresa(env, usuario)) {
    return { error: 'Esta cuenta no firma por la empresa', status: 403 };
  }
  const img = revisarImagen(cuerpo?.imagen);
  if (img.error) return { error: img.error, status: 400 };
  const fila = {
    imagen: img.imagen, nombre: limpio(nombre, 160) || String(usuario),
    cargo: 'Firma de la empresa', actualizada_en: new Date().toISOString(),
  };
  const ya = await miFirma(env, usuario);
  if (ya === undefined) return { error: 'Falta la tabla firmas_guardadas', status: 503 };
  if (ya) await actualizar(env, `firmas_guardadas?usuario=eq.${encodeURIComponent(usuario)}`, fila);
  else await insertar(env, 'firmas_guardadas', { usuario, ...fila });
  await anotar(env, usuario, 'firma_guardada', null,
    ya ? 'reemplazó su firma guardada de la empresa' : 'guardó su firma de la empresa', fila.nombre);
  return { ok: true, firma: { imagen: fila.imagen, actualizada_en: fila.actualizada_en } };
}

export async function olvidarFirmaEmpresa(env, usuario) {
  if (!firmaPorEmpresa(env, usuario)) {
    return { error: 'Esta cuenta no firma por la empresa', status: 403 };
  }
  await borrar(env, `firmas_guardadas?usuario=eq.${encodeURIComponent(usuario)}`);
  await anotar(env, usuario, 'firma_guardada', null, 'borró su firma guardada de la empresa', null);
  return { ok: true };
}

/** La imagen guardada para firmar un documento, o un error. */
export async function imagenGuardadaEmpresa(env, usuario) {
  if (!firmaPorEmpresa(env, usuario)) {
    return { error: 'Esta cuenta no firma por la empresa', status: 403 };
  }
  const f = await miFirma(env, usuario);
  if (!f) return { error: 'No tiene una firma guardada. Dibújela en el recuadro.', status: 400 };
  return { imagen: f.imagen };
}
