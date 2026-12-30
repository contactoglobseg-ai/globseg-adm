/**
 * Administración Seguridad Garridos — Worker
 *
 * Identidad: cuenta propia con usuario y contraseña (ver sesion.js). La
 * contraseña nunca se guarda, solo su derivación PBKDF2, y la sesión viaja en
 * una cookie firmada, HttpOnly y SameSite=Strict.
 *
 * Datos: Supabase (Postgres). El control de quién ve qué vive acá, no en la
 * base: las tablas están cerradas y solo este Worker las abre.
 */

import { buscar, primero, insertar, insertarSinDuplicar, actualizar, borrar, anotar, ErrorDatos }
  from './datos.js';
import { ingresar, cambiarClave, crearSesion, leerSesion, cookieSesion, cookieBorrada,
         duracionSesion } from './sesion.js';
import { hoyISO, sumarDias, diasEntre, esFecha, periodoDe, fechasMovibles }
  from './fechas.js';
import * as cotiz from './cotizaciones.js';
import * as lote from './lote.js';
import * as asis from './asistencia.js';
import * as rrhh from './rrhh.js';
import * as carga from './carga.js';
import * as arch from './archivos.js';
import * as ing from './ingreso.js';
import * as docs from './documentos.js';
import * as prev from './prevencion.js';
import * as activos from './activos.js';
import * as rotaciones from './rotaciones.js';
import * as planilla from './planilla.js';
import * as pagos from './pagos.js';
import * as usr from './usuarios.js';
import * as alertas from './alertas.js';
import * as mandante from './mandante.js';
import * as tareas from './tareas.js';
import * as compras from './compras.js';
import * as maestros from './maestros.js';
import * as notasVenta from './notas.js';
import * as contab from './contabilidad.js';
import * as vac from './vacaciones.js';
import * as liq from './liquidaciones.js';
import * as tex from './turnosextra.js';
import { redireccionHttps, cabecerasSeguridad, conCabeceras, soloHttps }
  from './seguridad.js';
import { ipDe, huellaDe, revisarLimite, limpiarHuellas, MENSAJES as MENSAJES_LIMITE,
         revisarLimitePuerta, anotarIntento, limpiarIntentos,
         MENSAJES_PUERTA } from './limite.js';

const IVA = 0.19;

/**
 * Los módulos que abre cada rol.
 *
 * 22-10-2026, decisión del gerente: **el módulo de RRHH lo tienen todas las
 * cuentas de oficina**, no solo gerencia y RRHH. La administración son cuatro
 * personas que se cubren entre ellas, y tener que pedirle a una de ellas que
 * mirara un contrato o un vencimiento de OS-10 era justamente el trámite que
 * hacía que nadie lo mirara.
 *
 * Lo que eso abre, dicho sin adornos, porque no es una pestaña más: sueldos,
 * liquidaciones, finiquitos, RUT, previsión de salud y cuenta bancaria de cada
 * trabajador, y además la puerta laboral de Documentos —un contrato lleva el
 * sueldo y la cuenta escritos en el cuerpo—. Si mañana alguno de esos datos no
 * debe verlos un rol, el cambio es sacarle `rrhh` de esta lista y nada más.
 *
 * Los guardias siguen afuera: no tienen cuenta en `usuarios`, y su sesión del
 * libro de asistencia ni siquiera consulta esta tabla.
 *
 * 29-10-2026: **esta lista se mudó a la base** —a la tabla `roles_permisos` y
 * a la columna `usuarios.permisos_extra`— y se edita desde Sistema → Usuarios.
 * Lo que decía acá vive ahora en `src/usuarios.js` como respaldo, y se usa tal
 * cual mientras la migración no esté aplicada: en este proyecto una migración
 * no se aplica sola, y dejar a la oficina sin permisos esperando que alguien
 * pegue SQL habría sido cambiar un problema por otro peor.
 */

// ---------------------------------------------------------------- utilidades
const json = (datos, status = 200) =>
  new Response(JSON.stringify(datos), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
               ...soloHttps() },
  });

const error = (mensaje, status = 400) => json({ error: mensaje }, status);

const entero = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : null;
};

// ---------------------------------------------------------------- identidad
async function identificar(request, env) {
  const nombre = await leerSesion(request, env);
  if (!nombre) return null;
  const u = await primero(env,
    `usuarios?select=*&activo=is.true&usuario=eq.${encodeURIComponent(nombre)}`);
  if (!u) return null;   // cuenta borrada o desactivada con la sesión abierta
  return { ...u, permisos: await usr.permisosDe(env, u) };
}

const sinClave = (u) => ({
  usuario: u.usuario, nombre: u.nombre, rol: u.rol,
  debe_cambiar_clave: u.debe_cambiar_clave, permisos: u.permisos,
  puede_borrar: u.puede_borrar === true,
});

/**
 * Nombres de quienes pueden borrar. La pantalla los muestra para que el que no
 * puede sepa a quién pedírselo, en vez de toparse con un botón apagado.
 * Si la columna todavía no existe, no se inventa a nadie.
 */
async function quienBorra(env) {
  try {
    const filas = await buscar(env,
      'usuarios?select=nombre&puede_borrar=is.true&activo=is.true&order=nombre.asc');
    return filas.map((f) => f.nombre);
  } catch {
    return [];
  }
}

const puede = (usuario, modulo) => !!usuario?.permisos?.includes(modulo);

// ---------------------------------------------------------------- ciclos
/**
 * Mantiene al día los periodos de facturación:
 *  - crea el primero de cada servicio activo;
 *  - cuando un periodo termina, lo pasa a "solicitar_oc" y abre el siguiente;
 *  - un servicio cargado con fecha retroactiva recupera todos sus periodos
 *    en esta misma pasada.
 * Corre al entrar al panel, así que no depende de ninguna tarea programada.
 */
async function ponerCiclosAlDia(env) {
  const hoy = hoyISO();
  const servicios = await buscar(env,
    'servicios?select=id,fecha_inicio,dias_ciclo,ciclo_tipo,monto_neto&activo=is.true');

  const nuevos = [];
  const cierres = [];

  const correcciones = [];

  for (const s of servicios) {
    // Primero se enderezan los periodos ya grabados cuyas fechas no son las que
    // corresponden al ciclo. Los primeros servicios se cargaron sumando 30 días
    // y el día de cobro se fue atrasando; dejar eso esperando a que alguien
    // apriete un botón era pedirle a la oficina que arreglara un error del
    // sistema. Solo se tocan los que no tienen nada comprometido con el cliente.
    const suyos = await buscar(env,
      `ciclos?select=id,numero,desde,hasta,estado&servicio_id=eq.${s.id}&order=numero.asc`);
    for (const c of suyos) {
      if (!fechasMovibles(c.estado)) continue;
      const q = periodoDe(s, c.numero);
      if (c.desde === q.desde && c.hasta === q.hasta) continue;
      correcciones.push({ id: c.id, numero: c.numero, desde: q.desde, hasta: q.hasta,
                          antes: `${c.desde}→${c.hasta}` });
    }

    const ultimo = suyos.length ? suyos[suyos.length - 1] : null;

    if (ultimo && ultimo.estado === 'en_curso' && diasEntre(ultimo.hasta, hoy) >= 0) {
      cierres.push({ servicio_id: s.id, numero: ultimo.numero });
    }

    // Cada periodo se calcula desde la fecha de inicio por su número, no
    // encadenando desde el anterior. Encadenar hacía que un periodo mal
    // grabado arrastrara a todos los siguientes, y en el modo mensual
    // desalineaba el día de cobro.
    let numero = ultimo ? ultimo.numero : 0;
    const tope = numero + 500;   // freno ante una fecha de inicio absurda
    while (numero < tope) {
      const n = numero + 1;
      const { desde, hasta } = periodoDe(s, n);
      if (diasEntre(desde, hoy) < 0) break;   // ese periodo todavía no empieza
      nuevos.push({
        servicio_id: s.id, numero: n, desde, hasta,
        estado: diasEntre(hasta, hoy) >= 0 ? 'solicitar_oc' : 'en_curso',
        monto_neto: s.monto_neto ?? null,
      });
      numero = n;
    }
  }

  for (const c of correcciones) {
    await actualizar(env, `ciclos?id=eq.${c.id}`,
      { desde: c.desde, hasta: c.hasta, actualizado_en: new Date().toISOString() });
  }
  if (correcciones.length) {
    await anotar(env, 'sistema', 'ciclo', null, 'fechas enderezadas',
      `${correcciones.length} periodo${correcciones.length > 1 ? 's' : ''}: `
      + correcciones.slice(0, 12).map((c) => `N°${c.numero} ${c.antes} → ${c.desde}→${c.hasta}`).join('; '));
  }

  for (const c of cierres) {
    await actualizar(env, `ciclos?servicio_id=eq.${c.servicio_id}&numero=eq.${c.numero}`,
      { estado: 'solicitar_oc', actualizado_en: new Date().toISOString() });
  }
  if (nuevos.length) {
    await insertarSinDuplicar(env, 'ciclos', nuevos, 'servicio_id,numero');
  }
  return nuevos.length + cierres.length + correcciones.length;
}

/**
 * Encuentra la instalación por nombre, o la crea junto con su cliente si no
 * existe. Así la oficina puede dar de alta un parque nuevo sin que nadie tenga
 * que cargarlo antes en otra pantalla.
 *
 * La comparación es sin mayúsculas ni espacios de sobra, para que "PMGD Rengo"
 * y "pmgd rengo " no terminen siendo dos instalaciones distintas.
 */
const mismoNombre = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function resolverCliente(env, usuario, nombre) {
  const clientes = await buscar(env, 'clientes?select=id,nombre');
  const ya = clientes.find((c) => mismoNombre(c.nombre, nombre));
  if (ya) return ya;
  const [nuevo] = await insertar(env, 'clientes', { nombre: nombre.trim() });
  await anotar(env, usuario.usuario, 'cliente', nuevo.id, 'creado', nombre.trim());
  return nuevo;
}

async function resolverInstalacion(env, usuario, cuerpo) {
  if (entero(cuerpo.instalacion_id)) {
    const i = await primero(env, `instalaciones?select=id&id=eq.${entero(cuerpo.instalacion_id)}`);
    return i || { error: 'Esa instalación no existe' };
  }

  const nombre = (cuerpo.instalacion || '').trim();
  if (!nombre) return { error: 'Escriba el nombre de la instalación' };
  if (nombre.length > 160) return { error: 'El nombre de la instalación es demasiado largo' };

  const instalaciones = await buscar(env, 'instalaciones?select=id,nombre');
  const ya = instalaciones.find((i) => mismoNombre(i.nombre, nombre));
  if (ya) return { ...ya, ya_existia: true };

  const nombreCliente = (cuerpo.cliente || '').trim() || 'Sin cliente asignado';
  const cliente = await resolverCliente(env, usuario, nombreCliente);

  const [nueva] = await insertar(env, 'instalaciones', {
    cliente_id: cliente.id,
    nombre,
    // La calle la escribe quien da de alta la instalación desde su pantalla;
    // cuando la instalación se crea sola al escribir un nombre en un servicio
    // o en un extra, no viene y queda para después.
    direccion: (cuerpo.direccion || '').trim().slice(0, 200) || null,
    comuna: (cuerpo.comuna || '').trim() || null,
    region: (cuerpo.region || '').trim() || null,
  });
  await anotar(env, usuario.usuario, 'instalacion', nueva.id, 'creada',
               `${nombre}${cuerpo.comuna ? ' · ' + cuerpo.comuna : ''} para ${nombreCliente}`);
  return nueva;
}

/** El periodo de esa instalación que contiene esa fecha, si existe. */
async function cicloDeLaFecha(env, instalacion_id, fecha) {
  const servicios = await buscar(env,
    `servicios?select=id&instalacion_id=eq.${instalacion_id}`);
  if (!servicios.length) return null;
  const ids = servicios.map((s) => s.id).join(',');
  return primero(env,
    `ciclos?select=id,numero,estado,desde,hasta&servicio_id=in.(${ids})`
    + `&desde=lte.${fecha}&hasta=gte.${fecha}&order=id.asc`);
}

// ---------------------------------------------------------------- panel
const ORDEN = { solicitar_oc: 1, pendiente_facturacion: 2, en_curso: 3, cerrado: 4 };

async function panel(env) {
  const [ciclos, sueltos, instalaciones] = await Promise.all([
    buscar(env, 'v_ciclos?select=*'),
    buscar(env, 'v_extras?select=*&ciclo_id=is.null&order=fecha.asc'),
    // v_ciclos trae el cliente; v_extras no, y el panel ahora filtra por
    // empresa. Se arma acá en vez de rehacer la vista: son unas pocas filas y
    // en este proyecto una migración no se aplica sola.
    buscar(env, 'v_instalaciones?select=id,cliente'),
  ]);

  const clienteDe = new Map(instalaciones.map((i) => [i.id, i.cliente]));
  for (const e of sueltos) e.cliente = clienteDe.get(e.instalacion_id) || '';

  for (const c of ciclos) {
    // La vista entrega neto e IVA; el total se arma acá para no repetir la
    // regla del 19% en dos lugares distintos.
    c.total_neto = Number(c.total_neto) || 0;
    c.extras_neto = Number(c.extras_neto) || 0;
    c.iva = Math.round(c.total_neto * IVA);
    c.total = c.total_neto + c.iva;
  }
  ciclos.sort((a, b) =>
    (ORDEN[a.estado] - ORDEN[b.estado]) || a.hasta.localeCompare(b.hasta));

  // El resumen de las fichas se dejó de calcular acá: con una empresa elegida
  // tiene que cuadrar con las filas que se están viendo, y eso solo lo sabe la
  // pantalla. Escrito en las dos puntas, un día dirían cosas distintas, que es
  // justo lo que pasó con el subtotal de las cotizaciones. Lo hace
  // `resumirPanel()` en public/index.html, con los mismos datos de acá.
  return { hoy: hoyISO(), ciclos, extras_sueltos: sueltos };
}

/**
 * Entrega el PDF de un documento que llegó como archivo.
 *
 * Sale por acá y nunca por una URL de Storage, igual que los documentos de la
 * ficha: el bucket es privado y la sesión se mira en cada pasada. La usan las
 * dos puertas —el panel y el libro de asistencia—, porque el que lo lee en el
 * teléfono y la que lo mandó piden el mismo papel.
 *
 * Va `inline`: lo que se hace con esto es leerlo, no guardarlo. Y con
 * `X-Frame-Options: DENY`, que no estorba porque la pantalla lo dibuja con
 * pdf.js en un canvas y no lo mete en un marco.
 */
async function responderPdfDocumento(env, fila) {
  if (!fila?.archivo_ruta) return error('Ese documento no tiene archivo', 404);
  const contenido = await arch.bajar(env, fila.archivo_ruta);
  return new Response(contenido, {
    headers: {
      'content-type': fila.archivo_tipo || 'application/pdf',
      'content-disposition': arch.comoAdjunto(fila.archivo_nombre || 'documento.pdf'),
      // La CSP va en las imágenes y no en los PDF, por lo mismo que en la
      // subida de RRHH: `default-src 'none'` bloquea el `embed` con que el
      // navegador monta su visor y la persona vería una hoja en blanco. Lo
      // que de verdad protege es que los bytes se revisaron al subir.
      ...(fila.archivo_tipo && fila.archivo_tipo !== 'application/pdf'
        ? { 'content-security-policy': "default-src 'none'" } : {}),
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cache-control': 'no-store, private',
      ...soloHttps(),
    },
  });
}

// ---------------------------------------------------------------- API
async function api(request, env, url, usuario) {
  const ruta = url.pathname.replace(/^\/api/, '');
  const metodo = request.method;

  // La subida de un archivo manda bytes, no JSON. Leerla acá como JSON no
  // fallaría con ruido —el catch la deja en {}— pero sí dejaría el cuerpo
  // consumido, y más abajo el archivo llegaría vacío sin que nada lo diga.
  // El envío de prevención manda el PDF y a quiénes va en el mismo formulario,
  // así que viaja como multipart y no como JSON. Se lee más abajo, donde se
  // sabe que es esa ruta.
  const esSubidaDeArchivo = metodo === 'POST'
    && (/^\/rrhh\/documentos\/\d+\/archivo$/.test(ruta)
        || /^\/pagos\/estados\/\d+\/archivo$/.test(ruta)
        || /^\/documentos\/prevencion(\/carpeta|\/guardados)?$/.test(ruta)
        || /^\/tareas\/\d+\/archivo$/.test(ruta)
        || /^\/compras\/\d+\/archivo$/.test(ruta)
        || ruta === '/liquidaciones/archivo');

  // PUT entra desde el 04-11-2026: la semana de la rotación se manda entera y
  // reemplaza lo que había, que es exactamente lo que significa PUT. Era la
  // única ruta del sistema con ese método, así que no estaba en esta lista y
  // el cuerpo llegaba vacío: la pantalla guardaba y el servidor contestaba
  // «No llegó ningún día que guardar», sin que nada estuviera mal del otro
  // lado. Si mañana se agrega otro método, se agrega acá o pasa lo mismo.
  const cuerpo = ['POST', 'PATCH', 'PUT'].includes(metodo) && !esSubidaDeArchivo
    ? await request.json().catch(() => ({}))
    : {};

  if (ruta === '/yo') {
    return json({ usuario: { ...sinClave(usuario), turnos_extra: tex.puede(env, usuario.usuario) },
                  quien_borra: await quienBorra(env) });
  }

  if (ruta === '/clave' && metodo === 'POST') {
    const r = await cambiarClave(env, usuario, cuerpo.actual, cuerpo.nueva);
    if (r.error) return error(r.error, r.status);
    await anotar(env, usuario.usuario, 'usuario', null, 'cambió su contraseña', null);
    return json({ ok: true });
  }

  // Con la contraseña inicial sin cambiar, lo único permitido es cambiarla.
  if (usuario.debe_cambiar_clave) {
    return error('Tiene que cambiar su contraseña antes de usar el sistema', 403);
  }

  // Catálogos: los usan los dos módulos, así que basta con cualquiera de ellos.
  if (ruta === '/catalogos' && metodo === 'GET') {
    if (!puede(usuario, 'facturacion') && !puede(usuario, 'cotizaciones')) {
      return error('Sin acceso a este módulo', 403);
    }
    const [tarifas, instalaciones, clientes] = await Promise.all([
      buscar(env, 'tarifas?select=*&activo=is.true&order=grupo.asc,precio.asc'),
      buscar(env, 'v_instalaciones?select=id,nombre,comuna,cliente&activa=is.true&order=nombre.asc'),
      // select=* y no la lista de columnas: así trae giro, teléfono y condición
      // de pago cuando la migración de Registros está aplicada, y no se cae
      // cuando todavía no lo está.
      buscar(env, 'clientes?select=*&activo=is.true&order=nombre.asc'),
    ]);
    return json({ tarifas, instalaciones, clientes });
  }

  // Acciones sobre varios registros marcados a la vez. El permiso lo revisa
  // adentro, porque depende de qué se esté tocando.
  if (ruta === '/lote' && metodo === 'POST') {
    // Borrar es lo único que no se puede deshacer leyendo la bitácora, así que
    // no basta el módulo: hace falta el permiso personal.
    if (cuerpo.accion === 'borrar' && usuario.puede_borrar !== true) {
      const quienes = await quienBorra(env);
      return error(quienes.length
        ? `Solo ${quienes.join(' o ')} puede eliminar. Pídaselo.`
        : 'No tiene permiso para eliminar.', 403);
    }
    const r = await lote.aplicar(env, usuario, puede, cuerpo);
    if (r.error) return error(r.error, r.status);
    return json(r);
  }

  // ---------------------------------------------------------- usuarios
  // Quién entra al sistema y qué abre. Lo tiene solo gerencia: es la pantalla
  // desde la que se reparten los demás permisos, incluido el de ver sueldos,
  // así que no se gana entrando por otra puerta.
  //
  // Las cuentas de los guardias se leen acá para verlas junto a las de la
  // oficina, pero quien las toca sigue siendo `/trabajadores/:id`, que pide
  // `personal`: Joaquín no perdió ningún botón de los que ya usaba.
  // ------------------------------------------------------------- tareas
  // Pedidos entre cuentas de la oficina (src/tareas.js). Los abre cualquier
  // cuenta con algún módulo; adentro, cada tarea la ven solo quien la pidió y
  // a quien se la pidieron.
  if (ruta === '/tareas' || ruta.startsWith('/tareas/')) {
    if (!usuario.permisos?.length) return error('Sin acceso a este módulo', 403);
    const yo = usuario.usuario;
    const hostPedido = (request.headers.get('host') || url.host).split(':')[0].toLowerCase();
    const base = `${hostPedido === 'localhost' || hostPedido === '127.0.0.1' ? 'http' : 'https'}://${request.headers.get('host') || url.host}`;
    const resp = (r, ok = 200) => (r.error ? error(r.error, r.status) : json(r, ok));

    if (ruta === '/tareas' && metodo === 'GET') return json(await tareas.listar(env, yo));
    if (ruta === '/tareas' && metodo === 'POST') return resp(await tareas.crear(env, yo, cuerpo, base), 201);
    let mT = ruta.match(/^\/tareas\/(\d+)$/);
    if (mT && metodo === 'GET') return resp(await tareas.ver(env, Number(mT[1]), yo));
    mT = ruta.match(/^\/tareas\/(\d+)\/(hecha|devuelta|anulada|reabrir)$/);
    if (mT && metodo === 'POST') return resp(await tareas.cambiar(env, Number(mT[1]), yo, mT[2], cuerpo.nota, base));
    mT = ruta.match(/^\/tareas\/(\d+)\/comentarios$/);
    if (mT && metodo === 'POST') return resp(await tareas.comentar(env, Number(mT[1]), yo, cuerpo.texto), 201);
    mT = ruta.match(/^\/tareas\/(\d+)\/avisar$/);
    if (mT && metodo === 'POST') return json(await tareas.avisarNueva(env, Number(mT[1]), yo, base));
    mT = ruta.match(/^\/tareas\/(\d+)\/archivo$/);
    if (mT && metodo === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > arch.MAX_BYTES) {
        return error('El archivo pesa más de 10 MB', 413);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      let nombre = '';
      try { nombre = decodeURIComponent(request.headers.get('x-archivo-nombre') || ''); } catch (_) {}
      return resp(await tareas.subirArchivo(env, Number(mT[1]), yo, bytes, nombre), 201);
    }
    if (mT && metodo === 'GET') {
      const a = await tareas.archivo(env, Number(mT[1]), yo);
      if (!a) return error('Esa tarea no tiene archivo', 404);
      return new Response(a.contenido, { headers: {
        'content-type': a.tipo, 'content-disposition': arch.comoAdjunto(a.nombre),
        ...(a.tipo === 'application/pdf' ? {} : { 'content-security-policy': "default-src 'none'" }),
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
        'cache-control': 'no-store, private', ...soloHttps(),
      } });
    }
    return error('Ruta no encontrada', 404);
  }

  if (ruta === '/usuarios' || ruta.startsWith('/usuarios/')) {
    if (!puede(usuario, 'usuarios')) return error('Sin acceso a este módulo', 403);

    if (ruta === '/usuarios' && metodo === 'GET') {
      const [datos, guardias] = await Promise.all([
        usr.listar(env), usr.listarGuardias(env),
      ]);
      return json({ ...datos, guardias, yo: usuario.usuario });
    }
    if (ruta === '/usuarios' && metodo === 'POST') {
      const r = await usr.crear(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }

    const mCuenta = ruta.match(/^\/usuarios\/cuenta\/([a-z0-9]+)$/);
    if (mCuenta && metodo === 'PATCH') {
      const r = await usr.editar(env, usuario.usuario, mCuenta[1], cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    const mRol = ruta.match(/^\/usuarios\/rol\/([a-z]+)$/);
    if (mRol && metodo === 'PATCH') {
      const r = await usr.editarRol(env, usuario.usuario, mRol[1], cuerpo.permisos);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    return error('Ruta no encontrada', 404);
  }

  // ---------------------------------------------------------- cotizaciones
  if (ruta.startsWith('/cotizaciones')) {
    if (!puede(usuario, 'cotizaciones')) return error('Sin acceso a este módulo', 403);

    if (ruta === '/cotizaciones' && metodo === 'GET') {
      // La UF va acá y no en /catalogos: la pide la pantalla que cotiza, y
      // /catalogos lo llaman todas las cuentas al arrancar.
      const [cotizaciones, uf, con_uf, clientes] = await Promise.all([
        cotiz.listar(env), cotiz.ufVigente(env), cotiz.soportaUF(env), cotiz.clientesGuardados(env),
      ]);
      return json({ cotizaciones, uf, con_uf, clientes });
    }
    if (ruta === '/cotizaciones' && metodo === 'POST') {
      const r = await cotiz.crear(env, usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json({ ok: true, cotizacion: r.cotizacion }, 201);
    }
    const m = ruta.match(/^\/cotizaciones\/(\d+)$/);
    if (m && metodo === 'GET') {
      const c = await cotiz.conItems(env, Number(m[1]));
      return c ? json({ cotizacion: c }) : error('Esa cotización no existe', 404);
    }
    if (m && metodo === 'PATCH') {
      const r = await cotiz.editar(env, usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json({ ok: true });
    }
    return error('Ruta no encontrada', 404);
  }

  // ---------------------------------------------------------- asistencia
  // La oficina crea trabajadores y lee el libro. No marca por nadie: la marca
  // la hace el guardia desde asistencia.seggarridos.com, y eso es justamente
  // lo que le da valor como respaldo. Lo único que puede escribir en el libro
  // es una corrección, firmada y con motivo, para cerrar una jornada que quedó
  // sin salida (ver corregirJornada en asistencia.js).
  if (ruta === '/trabajadores' || ruta.startsWith('/trabajadores/')
      || ruta === '/libro' || ruta.startsWith('/libro/')) {
    if (!puede(usuario, 'personal')) return error('Sin acceso a este módulo', 403);

    if (ruta === '/trabajadores' && metodo === 'GET') {
      return json({ trabajadores: await asis.listarTrabajadores(env) });
    }
    if (ruta === '/trabajadores' && metodo === 'POST') {
      const r = await asis.crearTrabajador(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json({ ok: true, trabajador: r.trabajador }, 201);
    }
    const m = ruta.match(/^\/trabajadores\/(\d+)$/);
    if (m && metodo === 'PATCH') {
      const r = await asis.editarTrabajador(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json({ ok: true, trabajador: r.trabajador });
    }

    if (ruta === '/libro' && metodo === 'GET') {
      const p = url.searchParams;
      const hasta = esFecha(p.get('hasta')) ? p.get('hasta') : asis.fechaChile();
      const desde = esFecha(p.get('desde')) ? p.get('desde') : sumarDias(hasta, -29);
      if (diasEntre(desde, hasta) < 0) return error('El desde es posterior al hasta', 400);
      if (diasEntre(desde, hasta) > 400) return error('El rango no puede pasar de un año', 400);
      return json(await asis.libro(env, {
        desde, hasta,
        trabajador_id: entero(p.get('trabajador')) || null,
        instalacion_id: entero(p.get('instalacion')) || null,
      }));
    }

    // Cerrar una jornada que quedó sin salida. No edita la marca del guardia:
    // agrega la salida que falta, firmada por quien la pone y con el motivo,
    // y el libro la muestra señalada.
    if (ruta === '/libro/corregir' && metodo === 'POST') {
      const r = await asis.corregirJornada(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json({ ok: true, hora: r.hora, horas: r.horas, trabajador: r.trabajador }, 201);
    }
    return error('Ruta no encontrada', 404);
  }

  // ---------------------------------------------------------- recursos humanos
  //
  // Todo el módulo cuelga de `/rrhh` y de un solo permiso. Es el módulo con los
  // datos más sensibles del sistema —sueldos, salud, cuentas bancarias, RUT— y
  // por eso sigue teniendo puerta propia aunque desde el 22-10-2026 la tengan
  // todos los roles de oficina: quien entra acá lo hace por `rrhh` y no de
  // arrastre por `facturacion`, así que cerrarle el módulo a un rol es sacarle
  // una palabra de PERMISOS, no desarmar una ruta.
  if (ruta === '/rrhh' || ruta.startsWith('/rrhh/')) {
    if (!puede(usuario, 'rrhh')) return error('Sin acceso a este módulo', 403);
    const sub = ruta.replace(/^\/rrhh/, '') || '/';

    // La segunda puerta, como en /pagos y como la laboral de Documentos:
    // `rrhh` abre las fichas y lo que vence; lo que calcula o carga sueldos
    // pide además `remuneraciones`. Esconder la pestaña no cierra la ruta, y
    // es la ruta la que tiene el dato.
    const conSueldos = puede(usuario, 'remuneraciones');
    const sinSueldos = () => error('Esta parte lleva sueldos adentro y pide el módulo de '
      + 'sueldos y pagos', 403);

    if (sub === '/panel' && metodo === 'GET') {
      // Las fichas que llegaron por enlace se agregan acá y no dentro de
      // `panelRrhh` para no hacer que rrhh.js y ingreso.js se importen el uno
      // al otro: ingreso.js ya usa `camposFicha` y `editarFicha`.
      const p = await rrhh.panelRrhh(env);
      p.fichas_por_revisar = await ing.porRevisar(env);
      return json(p);
    }

    // Todo lo que los formularios necesitan para armarse, en un viaje.
    if (sub === '/catalogos' && metodo === 'GET') {
      const [tipos, afps, instalaciones, params] = await Promise.all([
        buscar(env, 'tipos_documento?select=*&activo=is.true&order=orden.asc'),
        buscar(env, 'afps?select=*&activa=is.true&order=nombre.asc'),
        buscar(env, 'v_instalaciones?select=id,nombre,cliente&activa=is.true&order=nombre.asc'),
        rrhh.parametros(env),
      ]);
      return json({
        tipos_documento: tipos,
        afps,
        instalaciones,
        cargos: asis.CARGOS,
        tipos_contrato: rrhh.TIPOS_CONTRATO,
        jornadas: rrhh.JORNADAS,
        tipos_ausencia: rrhh.TIPOS_AUSENCIA,
        causales: rrhh.CAUSALES,
        plantillas: carga.plantillas(),
        por_tanda: carga.POR_TANDA,
        parametros: Object.values(params),
      });
    }

    // ------------------------------------------------------------ personal
    if (sub === '/personal' && metodo === 'GET') {
      const personal = await buscar(env, 'v_personal?select=*&order=activo.desc,nombre.asc');
      return json({ personal });
    }

    // Alta completa: crea a la persona —con su cuenta del libro de asistencia,
    // que es la misma de siempre— y de paso le llena la ficha de RRHH.
    if (sub === '/personal' && metodo === 'POST') {
      const r = await asis.crearTrabajador(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      const ficha = rrhh.camposFicha(cuerpo);
      if (Object.keys(ficha).length) {
        await rrhh.editarFicha(env, usuario.usuario, r.trabajador.id, cuerpo);
      }
      return json({ ok: true, trabajador: r.trabajador }, 201);
    }

    // La historia laboral de una persona, armada al vuelo con lo que ya hay.
    // Va aparte de la ficha y no adentro: son decenas de hitos que solo se
    // miran cuando alguien pregunta desde cuándo pasa algo, y cargarlos en
    // cada apertura de ficha sería pagarlos siempre.
    let m = sub.match(/^\/personal\/(\d+)\/historial$/);
    if (m && metodo === 'GET') {
      const h = await rrhh.historialDe(env, Number(m[1]));
      return h ? json(h) : error('Esa persona no está en el registro', 404);
    }

    m = sub.match(/^\/personal\/(\d+)$/);
    if (m && metodo === 'GET') {
      const f = await rrhh.fichaCompleta(env, Number(m[1]));
      return f ? json(f) : error('Esa persona no está en el registro', 404);
    }
    if (m && metodo === 'PATCH') {
      // Lo que ya sabía manejar asistencia (baja, desbloqueo, clave) sigue ahí;
      // lo propio de RRHH va por su camino. Separarlos evita que un cambio de
      // ficha reactive sin querer una cuenta dada de baja.
      const id = Number(m[1]);
      const deAsistencia = ['activo', 'desbloquear', 'restablecer_clave', 'instalacion_id', 'cargo']
        .some((k) => k in cuerpo);
      if (deAsistencia) {
        const r = await asis.editarTrabajador(env, usuario.usuario, id, cuerpo);
        if (r.error) return error(r.error, r.status);
      }
      // Nombre y RUT van primero y por su lado: si el RUT viene malo, no se
      // guarda nada de la ficha, y la persona corrige y vuelve a guardar todo.
      const conIdentidad = rrhh.CAMPOS_IDENTIDAD.some((k) => k in cuerpo);
      let identidad = { cambios: 0 };
      if (conIdentidad) {
        identidad = await rrhh.editarIdentidad(env, usuario.usuario, id, cuerpo);
        if (identidad.error) return error(identidad.error, identidad.status);
      }
      const ficha = rrhh.camposFicha(cuerpo);
      if (Object.keys(ficha).length) {
        const r = await rrhh.editarFicha(env, usuario.usuario, id, cuerpo);
        if (r.error) return error(r.error, r.status);
      } else if (!deAsistencia && !conIdentidad) {
        return error('No hay nada que cambiar', 400);
      }
      return json({ ok: true, identidad_cambiada: identidad.cambios > 0 });
    }

    // ------------------------------------------------------------ contratos
    if (sub === '/contratos' && metodo === 'GET') {
      const p = url.searchParams;
      const filtros = ['select=*,trabajadores(nombre,rut,activo),instalaciones(nombre)'];
      if (entero(p.get('trabajador'))) filtros.push(`trabajador_id=eq.${entero(p.get('trabajador'))}`);
      if (p.get('estado')) filtros.push(`estado=eq.${encodeURIComponent(p.get('estado'))}`);
      filtros.push('order=fecha_inicio.desc');
      return json({ contratos: await buscar(env, `contratos?${filtros.join('&')}`) });
    }
    if (sub === '/contratos' && metodo === 'POST') {
      const r = await rrhh.crearContrato(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    m = sub.match(/^\/contratos\/(\d+)$/);
    if (m && metodo === 'PATCH') {
      const r = await rrhh.editarContrato(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    // Deshacer un término puesto por equivocación. Ruta propia y no una
    // bandera del PATCH: el PATCH se niega a tocar un contrato terminado, que
    // es justo el estado en el que esto tiene que entrar.
    m = sub.match(/^\/contratos\/(\d+)\/reabrir$/);
    if (m && metodo === 'POST') {
      const r = await rrhh.reabrirContrato(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------- fichas de ingreso
    if (sub === '/fichas-ingreso' && metodo === 'GET') {
      return json(await ing.listarEnlaces(env));
    }
    if (sub === '/fichas-ingreso' && metodo === 'POST') {
      // El enlace sale apuntando al mismo lugar desde donde lo pidieron, así
      // no hay ningún dominio escrito a mano que se quede viejo. El Host lo
      // pone Cloudflare y en `wrangler dev` es el localhost.
      const hostPedido = (request.headers.get('host') || url.host).split(':')[0].toLowerCase();
      const esLocal = hostPedido === 'localhost' || hostPedido === '127.0.0.1';
      const base = `${esLocal ? 'http' : 'https'}://${request.headers.get('host') || url.host}`;
      const r = await ing.crearEnlace(env, usuario.usuario, cuerpo, base);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    m = sub.match(/^\/fichas-ingreso\/(\d+)$/);
    if (m && metodo === 'GET') {
      const r = await ing.detalleEnlace(env, Number(m[1]));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (m && metodo === 'PATCH') {
      const r = await ing.anularEnlace(env, usuario.usuario, Number(m[1]), cuerpo.motivo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    // La foto o el PDF de un papel que mandó la persona. Mismas cabeceras que
    // el archivo de un documento: se abre en una pestaña, sin poder correr nada.
    m = sub.match(/^\/fichas-ingreso\/(\d+)\/archivo\/([a-z_]+)$/);
    if (m && metodo === 'GET') {
      const a = await ing.archivoDeFicha(env, Number(m[1]), m[2]);
      if (!a) return error('Ese papel no se subió', 404);
      return new Response(a.contenido, { headers: {
        'content-type': a.tipo,
        'content-disposition': arch.comoAdjunto(a.nombre),
        // Lo mismo que el archivo de un documento: CSP cerrada para las
        // imágenes, ninguna para el PDF, que si no el visor queda en blanco.
        ...(a.tipo === 'application/pdf' ? {} : { 'content-security-policy': "default-src 'none'" }),
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'cache-control': 'no-store, private',
        ...soloHttps(),
      } });
    }
    // Deshacer una anulación. Anular lo puede cualquiera con RRHH; restaurar,
    // solo gerencia, que es quien responde si una ficha se perdió.
    m = sub.match(/^\/fichas-ingreso\/(\d+)\/restaurar$/);
    if (m && metodo === 'POST') {
      if (usuario.rol !== 'gerencia') return error('Solo gerencia puede restaurar una ficha anulada', 403);
      const r = await ing.restaurarEnlace(env, usuario.usuario, Number(m[1]));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    m = sub.match(/^\/fichas-ingreso\/(\d+)\/aceptar$/);
    if (m && metodo === 'POST') {
      const r = await ing.aceptarFicha(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------------ documentos
    if (sub === '/documentos' && metodo === 'GET') {
      const p = url.searchParams;
      const filtros = ['select=*'];
      if (entero(p.get('trabajador'))) filtros.push(`trabajador_id=eq.${entero(p.get('trabajador'))}`);
      if (p.get('tipo')) filtros.push(`tipo=eq.${encodeURIComponent(p.get('tipo'))}`);
      if (p.get('grupo')) filtros.push(`tipo_grupo=eq.${encodeURIComponent(p.get('grupo'))}`);
      if (p.get('solo_activos') !== 'no') filtros.push('trabajador_activo=is.true');
      filtros.push('order=fecha_vencimiento.asc.nullslast');
      // `lista` y no `docs`: `docs` es el módulo de documentos generados, que se
      // importa arriba, y una variable local con ese nombre lo tapa.
      const lista = await buscar(env, `v_documentos?${filtros.join('&')}`);
      // El estado se filtra acá y no en la consulta porque lo calcula la vista
      // a partir de la fecha de hoy, y PostgREST no filtra por una expresión.
      const estado = p.get('estado');
      return json({ documentos: estado ? lista.filter((d) => d.estado === estado) : lista });
    }
    // ------------------------------------------- alertas y Pronexo (17-11)
    // La pantalla Documentación: el estado de cada persona, a quién se le
    // manda el correo diario y cómo salieron los últimos.
    if (sub === '/alertas' && metodo === 'GET') return json(await alertas.pantalla(env));
    if (sub === '/alertas/correo' && metodo === 'GET') {
      const r = await alertas.enviarResumen(env, { soloVer: true });
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (sub === '/alertas/enviar' && metodo === 'POST') {
      const r = await alertas.enviarResumen(env, { origen: 'a_mano', quien: usuario.usuario });
      if (r.error && r.status) return error(r.error, r.status);
      return json(r);
    }
    m = sub.match(/^\/documentos\/(\d+)\/pronexo$/);
    if (m && metodo === 'POST') {
      const r = await alertas.marcarPronexo(env, usuario.usuario, Number(m[1]), cuerpo.subido !== false);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (sub === '/pronexo/todo' && metodo === 'POST') {
      const id = Number(cuerpo.trabajador_id) || null;
      const r = await alertas.marcarPronexoTodo(env, usuario.usuario, id);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    if (sub === '/documentos' && metodo === 'POST') {
      const r = await rrhh.crearDocumento(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    m = sub.match(/^\/documentos\/(\d+)$/);
    if (m && metodo === 'PATCH') {
      const r = await rrhh.editarDocumento(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ---------------------------------------------------------- vacaciones
    //
    // Las que piden los guardias desde asistencia. Las ve cualquiera con
    // `rrhh`; aprobar o rechazar, solo VACACIONES_APRUEBAN (José y Joaquín).
    if (sub === '/vacaciones' && metodo === 'GET') {
      if (!(await vac.tablaLista(env))) {
        return json({ sin_migracion: true, aviso: vac.avisoMigracion() }, 503);
      }
      return json(await vac.panel(env, usuario.usuario));
    }
    m = sub.match(/^\/vacaciones\/(\d+)$/);
    if (m && metodo === 'POST') {
      const r = await vac.resolver(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------------ ausencias
    if (sub === '/ausencias' && metodo === 'GET') {
      const p = url.searchParams;
      const filtros = ['select=*,trabajadores(nombre,rut)'];
      if (entero(p.get('trabajador'))) filtros.push(`trabajador_id=eq.${entero(p.get('trabajador'))}`);
      if (p.get('tipo')) filtros.push(`tipo=eq.${encodeURIComponent(p.get('tipo'))}`);
      if (esFecha(p.get('desde'))) filtros.push(`hasta=gte.${p.get('desde')}`);
      if (esFecha(p.get('hasta'))) filtros.push(`desde=lte.${p.get('hasta')}`);
      filtros.push('order=desde.desc');
      return json({ ausencias: await buscar(env, `ausencias?${filtros.join('&')}`) });
    }
    if (sub === '/ausencias' && metodo === 'POST') {
      const r = await rrhh.crearAusencia(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    m = sub.match(/^\/ausencias\/(\d+)$/);
    if (m && metodo === 'PATCH') {
      const r = await rrhh.editarAusencia(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------ cargas familiares
    if (sub === '/cargas' && metodo === 'POST') {
      const r = await rrhh.crearCarga(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    m = sub.match(/^\/cargas\/(\d+)$/);
    if (m && metodo === 'PATCH') {
      const r = await rrhh.editarCarga(env, usuario.usuario, Number(m[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------------ parámetros
    if (sub === '/parametros' && metodo === 'GET') {
      if (!conSueldos) return sinSueldos();
      const todos = await buscar(env, 'parametros_rrhh?select=*&order=codigo.asc,vigente_desde.desc');
      return json({ parametros: todos, vigentes: await rrhh.parametros(env) });
    }
    if (sub === '/parametros' && metodo === 'PATCH') {
      if (!conSueldos) return sinSueldos();
      const r = await rrhh.editarParametro(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------ liquidación
    // Calcula y devuelve; no guarda nada. Es una estimación para saber, antes
    // de comprometer un turno o un sueldo, cuánto da y cuánto cuesta.
    if (sub === '/liquidacion' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const t = await primero(env, `trabajadores?select=*&id=eq.${entero(cuerpo.trabajador_id)}`);
      if (!t) return error('Esa persona no está en el registro', 404);
      const contrato = entero(cuerpo.contrato_id)
        ? await primero(env, `contratos?select=*&id=eq.${entero(cuerpo.contrato_id)}`)
        : await primero(env,
            `contratos?select=*&trabajador_id=eq.${t.id}&estado=eq.vigente&order=fecha_inicio.desc`);
      if (!contrato) return error('Esa persona no tiene contrato cargado', 409);

      const mes = /^\d{4}-\d{2}$/.test(cuerpo.mes || '') ? cuerpo.mes : hoyISO().slice(0, 7);
      const p = await rrhh.parametros(env, `${mes}-28`);
      const [afp, tramos, cargasTodas] = await Promise.all([
        t.afp ? primero(env, `afps?select=*&nombre=eq.${encodeURIComponent(t.afp)}`) : null,
        buscar(env, 'tramos_impuesto?select=*&order=tramo.asc'),
        // Si la migración de cargas no se aplicó, la liquidación sale igual y
        // sin asignación familiar, en vez de no salir.
        buscar(env, `cargas_familiares?select=*&trabajador_id=eq.${t.id}`).catch(() => []),
      ]);
      // Las que corresponde pagar ese mes: acreditadas y vigentes al cierre.
      const cargas = rrhh.cargasQueCorresponden(cargasTodas, `${mes}-28`);
      // La UF y la UTM se pueden mandar en la llamada (para probar un mes
      // distinto) o salen de los parámetros, donde RRHH las carga cada mes.
      const uf = Number(cuerpo.uf) || rrhh.valor(p, 'uf', 0) || null;
      const utm = Number(cuerpo.utm) || rrhh.valor(p, 'utm', 0) || null;

      return json({
        mes,
        trabajador: { id: t.id, nombre: t.nombre, rut: t.rut, afp: t.afp,
                      salud_sistema: t.salud_sistema },
        contrato: { id: contrato.id, tipo: contrato.tipo, cargo: contrato.cargo },
        liquidacion: rrhh.liquidar({
          contrato, trabajador: t, p, afp, uf, utm, cargas,
          extra: { ...cuerpo.extra, tramos },
        }),
      });
    }

    // ------------------------------------------------------------ finiquito
    if (sub === '/finiquito' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const t = await primero(env, `trabajadores?select=*&id=eq.${entero(cuerpo.trabajador_id)}`);
      if (!t) return error('Esa persona no está en el registro', 404);
      const contrato = await primero(env,
        `contratos?select=*&trabajador_id=eq.${t.id}&order=fecha_inicio.desc,id.desc`);
      if (!contrato) return error('Esa persona no tiene contrato cargado', 409);
      if (!rrhh.CAUSALES[cuerpo.causal]) return error('Falta la causal de término', 400);
      const fechaTermino = esFecha(cuerpo.fecha_termino) ? cuerpo.fecha_termino : hoyISO();

      const p = await rrhh.parametros(env, fechaTermino);
      const ausencias = await buscar(env,
        `ausencias?select=tipo,desde,dias_habiles,estado&trabajador_id=eq.${t.id}`);

      // Con qué se imprime. El cálculo se mira en pantalla, pero el papel que
      // sale de acá va a la carpeta del trabajador y al contador, así que
      // tiene que decir de qué empresa y de qué contrato habla. Se leen acá y
      // no en la pantalla porque `datos_empresa` cuelga del módulo Documentos,
      // y a Sueldos entra gente que no tiene esa puerta.
      const [empresa, instalacion] = await Promise.all([
        buscar(env, 'datos_empresa?select=codigo,valor,por_confirmar'),
        contrato.instalacion_id
          ? primero(env, `instalaciones?select=nombre,comuna&id=eq.${contrato.instalacion_id}`)
          : null,
      ]);
      const dato = (c) => empresa.find((e) => e.codigo === c) || null;

      return json({
        trabajador: { id: t.id, nombre: t.nombre, rut: t.rut },
        empresa: {
          razon_social: dato('razon_social')?.valor || null,
          rut: dato('rut')?.valor || null,
          domicilio: dato('domicilio')?.valor || null,
          representante: dato('representante')?.valor || null,
          ciudad: dato('ciudad_contrato')?.valor || null,
          // Lo que nadie ha confirmado se dice, como en los contratos: un
          // finiquito firmado con la razón social equivocada no sirve.
          por_confirmar: empresa.filter((e) => e.por_confirmar
            && ['razon_social', 'rut', 'domicilio', 'representante'].includes(e.codigo))
            .map((e) => e.glosa || e.codigo),
        },
        contrato: {
          id: contrato.id,
          cargo: contrato.cargo,
          tipo: contrato.tipo,
          fecha_inicio: contrato.fecha_inicio,
          estado: contrato.estado,
          instalacion: instalacion?.nombre || null,
        },
        finiquito: rrhh.calcularFiniquito({
          trabajador: t, contrato,
          causal: cuerpo.causal, fechaTermino,
          avisoDado: cuerpo.aviso_dado === true,
          baseManual: entero(cuerpo.base),
          saldo: rrhh.saldoFeriado(t, ausencias, fechaTermino),
          p, uf: Number(cuerpo.uf) || rrhh.valor(p, 'uf', 0) || null,
        }),
      });
    }

    // ------------------------------------------------------------ carga masiva

    // ------------------------------------------------- archivo de un documento
    //
    // El archivo entra y sale por acá, nunca por una URL de Storage: el bucket
    // es privado y la sesión se mira en cada pasada. Ver src/archivos.js.
    const mArchivo = sub.match(/^\/documentos\/(\d+)\/archivo$/);
    if (mArchivo) {
      const doc = await primero(env,
        `documentos_trabajador?select=*,trabajadores(nombre)&id=eq.${Number(mArchivo[1])}`);
      if (!doc) return error('Ese documento no existe', 404);
      const quien = doc.trabajadores?.nombre || '';

      if (metodo === 'GET') {
        if (!doc.archivo_ruta) return error('Ese documento no tiene archivo cargado', 404);
        const contenido = await arch.bajar(env, doc.archivo_ruta);
        return new Response(contenido, {
          headers: {
            // El tipo es el que dedujo el servidor al subirlo, nunca el que
            // dijo el navegador; con `nosniff`, el navegador tampoco adivina.
            'content-type': doc.archivo_tipo,
            'content-disposition': arch.comoAdjunto(doc.archivo_nombre),
            // CSP solo para las imágenes, no para los PDF.
            //
            // Lo que una política así evita es que un archivo que no sea lo
            // que creemos ejecute algo en nuestro dominio. Eso ya lo frena
            // `arch.reconocer()`, que mira los bytes y no lo que dijo el
            // navegador: lo que llega acá es un PDF o una imagen de verdad.
            //
            // Y en el PDF la política estorba: el visor de PDF del navegador
            // se monta con `object`/`embed`, y `default-src 'none'` los
            // bloquea, así que el gerente apretaría «Ver archivo» y vería una
            // página en blanco. Eso convierte la función en nada.
            //
            // En imagen no cuesta nada y se deja puesta.
            ...(doc.archivo_tipo === 'application/pdf'
              ? {}
              : { 'content-security-policy': "default-src 'none'" }),
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
            'cache-control': 'no-store, private',
            ...soloHttps(),
          },
        });
      }

      if (metodo === 'DELETE') {
        if (!doc.archivo_ruta) return error('Ese documento no tiene archivo cargado', 404);
        await arch.borrar(env, doc.archivo_ruta);
        await actualizar(env, `documentos_trabajador?id=eq.${doc.id}`, {
          archivo_ruta: null, archivo_nombre: null, archivo_tipo: null,
          archivo_bytes: null, archivo_subido_por: null, archivo_subido_en: null,
        });
        await anotar(env, usuario.usuario, 'documento_rrhh', doc.id,
          'quitó el archivo', `${quien} · ${doc.archivo_nombre}`);
        return json({ ok: true });
      }

      if (metodo === 'POST') {
        // El tamaño se mira antes de leer nada: un archivo de cien megas no
        // puede llegar a cargarse en memoria para después rechazarlo.
        const declarado = Number(request.headers.get('content-length') || 0);
        if (declarado > arch.MAX_BYTES) {
          return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB. `
            + 'Si es una foto, sáquela de nuevo con menos resolución o conviértala a PDF.', 413);
        }

        const bytes = new Uint8Array(await request.arrayBuffer());
        if (!bytes.length) return error('No llegó ningún archivo', 400);
        if (bytes.length > arch.MAX_BYTES) {
          return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`, 413);
        }

        // Lo que el archivo es de verdad, por sus primeros bytes. El
        // `content-type` que manda el navegador lo elige el cliente.
        const reconocido = arch.reconocer(bytes);
        if (!reconocido) {
          return error('Ese archivo no es un PDF ni una imagen (JPG, PNG, WebP o HEIC). '
            + 'Si es un Word o un Excel, guárdelo como PDF antes de subirlo.', 415);
        }

        const nombre = arch.nombreSeguro(
          decodeURIComponent(request.headers.get('x-archivo-nombre') || ''),
          reconocido.ext);
        const ruta = arch.rutaPara(doc.trabajador_id, doc.id, reconocido.ext);
        const anterior = doc.archivo_ruta;

        await arch.subir(env, ruta, bytes, reconocido.tipo);
        try {
          await actualizar(env, `documentos_trabajador?id=eq.${doc.id}`, {
            archivo_ruta: ruta,
            archivo_nombre: nombre,
            archivo_tipo: reconocido.tipo,
            archivo_bytes: bytes.length,
            archivo_subido_por: usuario.usuario,
            archivo_subido_en: new Date().toISOString(),
          });
        } catch (e) {
          // Si la fila no se pudo actualizar, el archivo que acaba de subir no
          // lo apunta nadie: se saca, o queda ocupando espacio para siempre.
          await arch.borrar(env, ruta).catch(() => {});
          throw e;
        }

        // El anterior se borra al final y aparte: si falla, el documento ya
        // quedó bien apuntado al nuevo y lo único que sobra es un archivo
        // suelto. Al revés —borrar primero— un error dejaría al documento sin
        // ninguno de los dos.
        if (anterior && anterior !== ruta) {
          await arch.borrar(env, anterior).catch(
            (e) => console.error('No se pudo borrar el archivo reemplazado:', e.message));
        }

        await anotar(env, usuario.usuario, 'documento_rrhh', doc.id,
          anterior ? 'reemplazó el archivo' : 'subió el archivo',
          `${quien} · ${nombre} (${bytes.length < 1024
            ? bytes.length + ' bytes' : Math.round(bytes.length / 1024) + ' KB'})`);
        return json({
          ok: true,
          archivo: { nombre, tipo: reconocido.tipo, bytes: bytes.length },
          reemplazo: !!anterior,
        }, 201);
      }
      return error('Ruta no encontrada', 404);
    }

    if (sub === '/carga' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const r = await carga.cargar(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    return error('Ruta no encontrada', 404);
  }

  // ------------------------------------------ documentos desde plantilla
  //
  // La puerta es `documentos` **o** `rrhh`, y no uno solo, porque este módulo
  // lo usan dos áreas distintas: el prevencionista (que tiene `documentos` y
  // nada más) hace firmar entregas de EPP y charlas, y RRHH (que tiene `rrhh`
  // y nada más) emite los contratos. Pedir un solo permiso dejaría a una de
  // las dos afuera de su propio trabajo.
  //
  // Adentro hay una segunda puerta: una plantilla de clase `laboral` lleva el
  // sueldo y la cuenta bancaria escritos en el cuerpo, así que **exige `rrhh`**
  // aunque la cuenta haya entrado con `documentos`. Sin eso, operaciones vería
  // los sueldos al generar un contrato.
  // Activos y EPP. Misma puerta que documentos: lo usan dos áreas, el
  // prevencionista que entrega los elementos de protección y RRHH, y
  // operaciones que entrega radios y linternas.
  // ------------------------------------------------------------ estados de pago
  //
  // La carpeta que el mandante exige por instalación y por mes, y la nómina de
  // transferencias con que se pagan las remuneraciones.
  //
  // **Dos puertas, como en Documentos.** Armar y cursar el estado de pago es
  // cobranza, así que entra con `facturacion` o con `rrhh`. Pero lo que lleva
  // sueldos adentro —calcular el mes, el libro de remuneraciones, las
  // liquidaciones y la nómina de pago— **exige `rrhh`** aunque la cuenta haya
  // entrado por la otra puerta. Sin eso, quien arma la carpeta de cobro vería
  // de paso el sueldo y la cuenta bancaria de cada guardia.
  // ------------------------------------------------------------ turnos extra
  //
  // Lo que José anotaba en papel (30-12-2026). Solo las cuentas de
  // TURNOS_EXTRA_USUARIOS registran, quitan y ven. Ver src/turnosextra.js.
  if (ruta === '/turnos-extra' || ruta.startsWith('/turnos-extra/')) {
    if (!tex.puede(env, usuario.usuario)) {
      return error('Los turnos extra los registran José y Joaquín Garrido', 403);
    }
    if (!(await tex.tablaLista(env))) {
      return json({ sin_migracion: true, error: `Falta aplicar la migración ${tex.MIGRACION} en Supabase.` }, 503);
    }
    if (ruta === '/turnos-extra' && metodo === 'GET') {
      const r = await tex.delMes(env, url.searchParams.get('mes') || tex.mesDeHoy());
      if (r.error) return error(r.error, r.status);
      return json({ ...r, puede_registrar: tex.puedeRegistrar(env, usuario.usuario) });
    }
    if (metodo !== 'GET' && !tex.puedeRegistrar(env, usuario.usuario)) {
      return error('Los turnos extra los registran José y Joaquín Garrido; su cuenta solo los ve', 403);
    }
    if (ruta === '/turnos-extra' && metodo === 'POST') {
      const r = await tex.registrar(env, usuario.usuario, cuerpo);
      if (r.error) return json({ error: r.error, duplicado: Boolean(r.duplicado) }, r.status);
      return json(r, 201);
    }
    const mT = ruta.match(/^\/turnos-extra\/(\d+)$/);
    if (mT && metodo === 'DELETE') {
      const r = await tex.quitar(env, usuario.usuario, Number(mT[1]));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    return error('No encontrado', 404);
  }

  // ------------------------------------------------------------ liquidaciones
  //
  // Las del ERP, que RRHH sube por mes y cada guardia ve en asistencia. Hay
  // sueldo adentro: pide `remuneraciones`, no `rrhh`. Ver src/liquidaciones.js.
  if (ruta === '/liquidaciones' || ruta.startsWith('/liquidaciones/')) {
    if (!puede(usuario, 'remuneraciones')) {
      return error('Las liquidaciones piden el módulo de sueldos y pagos', 403);
    }
    if (!(await liq.tablaLista(env))) return json({ sin_migracion: true, error: liq.avisoMigracion() }, 503);
    if (ruta === '/liquidaciones/pendiente' && metodo === 'GET') {
      return json(await liq.pendiente(env, usuario.usuario));
    }
    if (ruta === '/liquidaciones' && metodo === 'GET') {
      const hoy = new Date();
      const previo = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth() - 1, 1));
      const porOmision = previo.toISOString().slice(0, 7);
      const periodo = liq.mesValido(url.searchParams.get('mes') || porOmision);
      if (!periodo) return error('Mes no válido', 400);
      return json({ ...(await liq.delMes(env, periodo)), puede_subir: liq.puedeSubir(env, usuario.usuario) });
    }
    const soloQuienSube = () => error('Las liquidaciones las sube Joaquín Garrido. '
      + 'Su cuenta puede verlas, pero no subirlas ni quitarlas.', 403);
    if (ruta === '/liquidaciones/archivo' && metodo === 'POST') {
      if (!liq.puedeSubir(env, usuario.usuario)) return soloQuienSube();
      const periodo = liq.mesValido(url.searchParams.get('mes'));
      const trabajadorId = Number(url.searchParams.get('trabajador'));
      if (!periodo || !trabajadorId) return error('Falta el mes o el trabajador', 400);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (!bytes.length) return error('No llegó ningún archivo', 400);
      if (bytes.length > arch.MAX_BYTES) return error('El archivo pesa demasiado', 413);
      const r = await liq.guardar(env, usuario.usuario, {
        trabajadorId, periodo, bytes,
        liquido: Number(request.headers.get('x-liquido')),
        paginas: Number(request.headers.get('x-paginas')),
      });
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    const mL = ruta.match(/^\/liquidaciones\/(\d+)(\/archivo)?$/);
    if (mL && mL[2] && metodo === 'GET') {
      const f = await liq.fila(env, Number(mL[1]));
      if (!f) return error('Esa liquidación no está en el registro', 404);
      return responderPdfDocumento(env, { archivo_ruta: f.archivo_ruta, archivo_tipo: 'application/pdf',
        archivo_nombre: `Liquidacion ${f.periodo.slice(0, 7)} - ${f.trabajadores?.nombre || ''}.pdf` });
    }
    if (mL && !mL[2] && metodo === 'DELETE') {
      if (!liq.puedeSubir(env, usuario.usuario)) return soloQuienSube();
      const r = await liq.quitar(env, usuario.usuario, Number(mL[1]));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    return error('Ruta no encontrada', 404);
  }

  if (ruta === '/pagos' || ruta.startsWith('/pagos/')) {
    if (!puede(usuario, 'facturacion') && !puede(usuario, 'rrhh')) {
      return error('Sin acceso a este módulo', 403);
    }
    const sub = ruta.replace(/^\/pagos/, '') || '/';
    // Desde el 03-11-2026 la segunda puerta es `remuneraciones` y no `rrhh`:
    // armar la carpeta del mandante es cobranza, pero calcular el mes y la
    // nómina de pago es otra cosa, y hay quien necesita lo primero sin lo
    // segundo. Ver supabase/migrations/20261103170000_modulo_remuneraciones.sql.
    const conSueldos = puede(usuario, 'remuneraciones');
    const sinSueldos = () => error('Esta parte lleva sueldos adentro y pide el módulo de '
      + 'sueldos y pagos', 403);

    const listo = await pagos.tablasListas(env);
    if (!listo.ok) {
      // `error` va además de `aviso` porque `pedir()` en la pantalla levanta
      // el mensaje de ahí: sin él, el aviso diría «Error 503» y nadie sabría
      // que lo que falta es pegar un archivo.
      return json({ sin_migracion: true, aviso: listo.aviso, error: listo.aviso }, 503);
    }

    // ----------------------------------------------------------- la carpeta
    if (sub === '/estados' && metodo === 'GET') {
      // Las instalaciones van en la misma respuesta y no en `/catalogos`: ese
      // catálogo pide facturación, y una cuenta de solo RRHH entra a esta
      // pantalla por la otra puerta y se quedaría sin la lista.
      const [lista, instalaciones] = await Promise.all([
        pagos.listarEstados(env, { mes: url.searchParams.get('mes') }),
        buscar(env, 'v_instalaciones?select=id,nombre,cliente&activa=is.true&order=nombre.asc'),
      ]);
      return json({ ...lista, instalaciones });
    }
    if (sub === '/estados' && metodo === 'POST') {
      const r = await pagos.crearEstado(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, r.ya_existia ? 200 : 201);
    }

    const mEstado = sub.match(/^\/estados\/(\d+)$/);
    if (mEstado && metodo === 'GET') {
      const r = await pagos.detalleEstado(env, Number(mEstado[1]));
      if (r.error) return error(r.error, r.status);
      // Las liquidaciones de la carpeta solo salen si la cuenta abre sueldos.
      // El resto de la carpeta —qué papel hay y cuál falta— lo ve cobranza.
      if (!conSueldos) { r.remuneraciones = []; r.totales = null; r.sin_sueldos = true; }
      return json(r);
    }
    if (mEstado && metodo === 'PATCH') {
      const r = await pagos.editarEstado(env, usuario.usuario, Number(mEstado[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // Registrar un papel sin archivo: lo generó la pantalla y se mandó, o vive
    // en otro lado. Lo que no se puede es perder el registro de que existe.
    const mDoc = sub.match(/^\/estados\/(\d+)\/documento$/);
    if (mDoc && metodo === 'POST') {
      const r = await pagos.registrarArchivo(env, usuario.usuario, Number(mDoc[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }

    // ------------------------------------------------- archivo de la carpeta
    // Mismo camino que el archivo de un documento de RRHH: bucket privado y la
    // sesión mirada en cada pasada, nunca una URL firmada.
    const mSubir = sub.match(/^\/estados\/(\d+)\/archivo$/);
    if (mSubir && metodo === 'POST') {
      const estadoId = Number(mSubir[1]);
      const padre = await primero(env, `estados_pago?select=id&id=eq.${estadoId}`);
      if (!padre) return error('Ese estado de pago no está en el registro', 404);
      const clase = url.searchParams.get('clase') || 'otro';

      const declarado = Number(request.headers.get('content-length') || 0);
      if (declarado > arch.MAX_BYTES) {
        return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`, 413);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (!bytes.length) return error('No llegó ningún archivo', 400);
      if (bytes.length > arch.MAX_BYTES) {
        return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`, 413);
      }
      const reconocido = arch.reconocer(bytes);
      if (!reconocido) {
        return error('Ese archivo no es un PDF, una imagen ni un Excel.', 415);
      }
      const nombre = arch.nombreSeguro(
        decodeURIComponent(request.headers.get('x-archivo-nombre') || ''), reconocido.ext);
      const ruta = `estados-pago/${estadoId}-${crypto.randomUUID()}.${reconocido.ext}`;
      await arch.subir(env, ruta, bytes, reconocido.tipo);
      try {
        const r = await pagos.registrarArchivo(env, usuario.usuario, estadoId, {
          clase, nombre, archivo_ruta: ruta, archivo_tipo: reconocido.tipo,
          archivo_bytes: bytes.length, nota: decodeURIComponent(
            request.headers.get('x-archivo-nota') || '') || null,
        });
        if (r.error) {
          // La fila no se escribió, así que el archivo recién subido no lo
          // apunta nadie: se saca, en vez de dejar basura en el bucket. El
          // motivo se devuelve tal cual —puede ser el de la migración que
          // falta— en vez de salir como un error del servidor.
          await arch.borrar(env, ruta).catch(() => {});
          return error(r.error, r.status);
        }
        return json(r, 201);
      } catch (e) {
        await arch.borrar(env, ruta).catch(() => {});
        throw e;
      }
    }

    const mArch = sub.match(/^\/estados\/(\d+)\/archivo\/(\d+)$/);
    if (mArch && (metodo === 'GET' || metodo === 'DELETE')) {
      const a = await primero(env, `estado_pago_archivos?select=*&id=eq.${mArch[2]}`
        + `&estado_pago_id=eq.${mArch[1]}`);
      if (!a) return error('Ese documento no está en el registro', 404);
      if (metodo === 'DELETE') {
        if (a.archivo_ruta) await arch.borrar(env, a.archivo_ruta).catch(() => {});
        await borrar(env, `estado_pago_archivos?id=eq.${a.id}`);
        await anotar(env, usuario.usuario, 'estado_pago', Number(mArch[1]),
          'quitó un documento', a.nombre);
        return json({ ok: true });
      }
      if (!a.archivo_ruta) return error('Ese registro no tiene archivo cargado', 404);
      const contenido = await arch.bajar(env, a.archivo_ruta);
      return new Response(contenido, {
        headers: {
          'content-type': a.archivo_tipo || 'application/octet-stream',
          'content-disposition': arch.comoAdjunto(a.nombre),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          ...soloHttps(),
        },
      });
    }

    // ------------------------------------------------------ remuneraciones
    if (sub === '/remuneraciones' && metodo === 'GET') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.listarMes(env, {
        mes: url.searchParams.get('mes'),
        instalacion_id: entero(url.searchParams.get('instalacion')),
      });
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (sub === '/remuneraciones/calcular' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.calcularMes(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (sub === '/remuneraciones/cerrar' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.cerrarMes(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (sub === '/remuneraciones/reabrir' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.reabrirMes(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    const mFila = sub.match(/^\/remuneraciones\/(\d+)$/);
    if (mFila && metodo === 'PATCH') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.editarFila(env, usuario.usuario, Number(mFila[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // ------------------------------------------------------------- nómina
    if (sub === '/nomina' && metodo === 'GET') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.nomina(env, {
        mes: url.searchParams.get('mes'),
        instalacion_id: entero(url.searchParams.get('instalacion')),
        incluir_borrador: url.searchParams.get('borrador') === 'si',
      });
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    // La misma nómina con el líquido del Libro de Remuneraciones del sistema
    // contable. El Excel lo lee la pantalla; acá llegan RUT, nombre y líquido.
    if (sub === '/nomina/libro' && metodo === 'POST') {
      if (!conSueldos) return sinSueldos();
      const r = await pagos.nominaDesdeLibro(env, { mes: cuerpo.mes, filas: cuerpo.filas });
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // La lista de bancos con su código. Se confirma desde la pantalla, igual
    // que los datos de la empresa: un código errado es una transferencia
    // rechazada, y nadie fuera del banco puede afirmarlo por nosotros.
    if (sub === '/bancos' && metodo === 'GET') {
      return json({ bancos: await buscar(env, 'bancos?select=*&order=orden.asc') });
    }
    const mBanco = sub.match(/^\/bancos\/(\d{1,4})$/);
    if (mBanco && metodo === 'PATCH') {
      if (!conSueldos) return sinSueldos();
      const campos = {};
      if (cuerpo.codigo_nuevo !== undefined) {
        return error('El código es la llave del banco: para corregirlo hay que agregar otro', 400);
      }
      if (cuerpo.nombre !== undefined) campos.nombre = String(cuerpo.nombre).trim();
      if (cuerpo.activo !== undefined) campos.activo = cuerpo.activo === true;
      // Guardar es confirmar, como en los datos de la empresa.
      campos.por_confirmar = cuerpo.por_confirmar === true;
      const fila = await actualizar(env, `bancos?codigo=eq.${mBanco[1]}`, campos);
      if (!fila?.length) return error('Ese banco no está en la lista', 404);
      await anotar(env, usuario.usuario, 'banco', null, 'editó un banco',
        `${mBanco[1]} · ${fila[0].nombre}`);
      return json({ ok: true, banco: fila[0] });
    }

    // La dotación de la instalación, para repartir el F30-1 y para ver a quién
    // le falta instalación asignada.
    if (sub === '/dotacion' && metodo === 'GET') {
      const d = await pagos.dotacion(env, {
        mes: url.searchParams.get('mes'),
        instalacion_id: entero(url.searchParams.get('instalacion')),
      });
      return json({
        trabajadores: d.trabajadores.map((t) => ({
          id: t.id, nombre: t.nombre, rut: t.rut, instalacion_id: t.instalacion_id,
        })),
        sin_instalacion: d.sin_instalacion.map((t) => ({ id: t.id, nombre: t.nombre })),
      });
    }

    return error('Ruta no encontrada', 404);
  }

  /**
   * Dependencias: los lugares separados que cuelgan de una instalación.
   *
   * Dos puertas, como Documentos: las carga quien mantiene el catálogo de
   * instalaciones (`facturacion`) y las necesita quien arma los turnos
   * (`personal`). Con una sola, el que cargó los parques no podría verlos o
   * el que reparte el turno no podría agregar uno.
   */
  if (ruta === '/dependencias' || ruta.startsWith('/dependencias/')) {
    if (!puede(usuario, 'facturacion') && !puede(usuario, 'personal')) {
      return error('Sin acceso a este módulo', 403);
    }
    const sub = ruta.replace(/^\/dependencias/, '') || '/';

    if (!(await rotaciones.tablasListas(env))) {
      return json({ sin_migracion: true, aviso: rotaciones.avisoMigracion(),
                    migracion: rotaciones.MIGRACION }, 503);
    }

    if (sub === '/' && metodo === 'GET') {
      return json({ dependencias: await rotaciones.listarDependencias(
        env, url.searchParams.get('instalacion')) });
    }
    if (sub === '/' && metodo === 'POST') {
      const r = await rotaciones.crearDependencia(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    const mD = sub.match(/^\/(\d+)$/);
    if (mD && metodo === 'PATCH') {
      const r = await rotaciones.editarDependencia(env, usuario.usuario, Number(mD[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    return error('Ruta no encontrada', 404);
  }

  /**
   * Rotación de patrullas. La puerta es `personal`, que hoy tienen exactamente
   * gerencia y operaciones —José y Joaquín—, que es quien arma los turnos. No
   * se inventó un módulo propio para no dejar a nadie afuera esperando que
   * alguien edite los permisos en la pantalla de Usuarios.
   */
  if (ruta === '/rotaciones' || ruta.startsWith('/rotaciones/')) {
    if (!puede(usuario, 'personal')) return error('Sin acceso a este módulo', 403);
    const sub = ruta.replace(/^\/rotaciones/, '') || '/';

    if (!(await rotaciones.tablasListas(env))) {
      return json({ sin_migracion: true, aviso: rotaciones.avisoMigracion(),
                    migracion: rotaciones.MIGRACION }, 503);
    }

    if (sub === '/' && metodo === 'GET') {
      return json(await rotaciones.listarRotaciones(env));
    }

    if (sub === '/' && metodo === 'POST') {
      const r = await rotaciones.crearRotacion(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }

    let mR = sub.match(/^\/(\d+)$/);
    if (mR && metodo === 'PATCH') {
      const r = await rotaciones.editarRotacion(env, usuario.usuario, Number(mR[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    mR = sub.match(/^\/(\d+)\/semana$/);
    if (mR && metodo === 'GET') {
      const r = await rotaciones.verSemana(env, Number(mR[1]), url.searchParams.get('fecha'));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    if (mR && metodo === 'PUT') {
      const r = await rotaciones.guardarSemana(env, usuario.usuario, Number(mR[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    return error('Ruta no encontrada', 404);
  }

  /**
   * Planilla de turnos: la tabla semanal donde se arrastra a los guardias. La
   * abre el permiso `planilla`, que el 27-11-2026 tienen Joaquín, José,
   * Sebastián y vislaj. Ver src/planilla.js.
   */
  if (ruta === '/planilla' || ruta.startsWith('/planilla/')) {
    if (!puede(usuario, 'planilla')) return error('Sin acceso a este módulo', 403);
    const sub = ruta.replace(/^\/planilla/, '') || '/';
    if (!(await planilla.tablaLista(env))) {
      return json({ sin_migracion: true, migracion: planilla.MIGRACION,
                    aviso: `Falta aplicar la migración ${planilla.MIGRACION} en Supabase.` }, 503);
    }
    if (sub === '/' && metodo === 'GET') {
      return json(await planilla.semana(env, url.searchParams.get('semana')));
    }
    if (sub === '/' && metodo === 'POST') {
      const r = await planilla.asignar(env, usuario.usuario, cuerpo);
      return r.error ? error(r.error, r.status) : json(r, 201);
    }
    if (sub === '/copiar' && metodo === 'POST') {
      const r = await planilla.copiarAnterior(env, usuario.usuario, cuerpo.semana);
      return r.error ? error(r.error, r.status) : json(r);
    }
    const mP = sub.match(/^\/(\d+)$/);
    if (mP && metodo === 'PATCH') {
      const r = await planilla.mover(env, usuario.usuario, Number(mP[1]), cuerpo);
      return r.error ? error(r.error, r.status) : json(r);
    }
    if (mP && metodo === 'DELETE') {
      return json(await planilla.quitar(env, usuario.usuario, Number(mP[1])));
    }
    return error('Ruta no encontrada', 404);
  }

  /**
   * Órdenes de compra: las que GLOBSEG emite a proveedores (con aprobación de
   * José o Joaquín) y las que mandan los clientes. Las abre el permiso
   * `compras`, que el 03-12-2026 tienen Joaquín, José, Sebastián y vislaj.
   * Ver src/compras.js.
   */
  if (ruta === '/compras' || ruta.startsWith('/compras/')) {
    if (!puede(usuario, 'compras')) return error('Sin acceso a este módulo', 403);
    if (!(await compras.tablaLista(env))) {
      return json({ sin_migracion: true, migracion: compras.MIGRACION,
                    aviso: `Falta aplicar la migración ${compras.MIGRACION} en Supabase.` }, 503);
    }
    const yo = usuario.usuario;
    const resp = (r, ok = 200) => (r.error ? error(r.error, r.status) : json(r, ok));
    if (ruta === '/compras' && metodo === 'GET') return json(await compras.listar(env, yo));
    if (ruta === '/compras' && metodo === 'POST') return resp(await compras.crear(env, yo, cuerpo), 201);
    let mC = ruta.match(/^\/compras\/(\d+)$/);
    if (mC && metodo === 'PATCH') return resp(await compras.editar(env, yo, Number(mC[1]), cuerpo));
    mC = ruta.match(/^\/compras\/(\d+)\/(aprobar|rechazar|anular)$/);
    if (mC && metodo === 'POST') {
      return resp(await compras.cambiarEstado(env, yo, Number(mC[1]), mC[2], cuerpo.motivo));
    }
    mC = ruta.match(/^\/compras\/(\d+)\/facturas$/);
    if (mC && metodo === 'POST') return resp(await compras.agregarFactura(env, yo, Number(mC[1]), cuerpo), 201);
    mC = ruta.match(/^\/compras\/facturas\/(\d+)$/);
    if (mC && metodo === 'PATCH') return resp(await compras.marcarPagada(env, yo, Number(mC[1]), cuerpo.pagada_en));
    if (mC && metodo === 'DELETE') return resp(await compras.quitarFactura(env, yo, Number(mC[1])));
    mC = ruta.match(/^\/compras\/(\d+)\/archivo$/);
    if (mC && metodo === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > arch.MAX_BYTES) {
        return error('El archivo pesa más de 10 MB', 413);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      let nombre = '';
      try { nombre = decodeURIComponent(request.headers.get('x-archivo-nombre') || ''); } catch (_) {}
      return resp(await compras.subirArchivo(env, yo, Number(mC[1]), bytes, nombre), 201);
    }
    if (mC && metodo === 'GET') {
      const a = await compras.archivo(env, Number(mC[1]));
      if (!a) return error('Esa orden no tiene archivo', 404);
      return new Response(a.contenido, { headers: {
        'content-type': a.tipo, 'content-disposition': arch.comoAdjunto(a.nombre),
        ...(a.tipo === 'application/pdf' ? {} : { 'content-security-policy': "default-src 'none'" }),
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
        'cache-control': 'no-store, private', ...soloHttps(),
      } });
    }
    return error('Ruta no encontrada', 404);
  }

  /**
   * Notas de venta (07-12-2026): se guardan con folio del servidor y salen en
   * el calendario. Las abre facturación. Ver src/notas.js.
   */
  if (ruta === '/notas-venta') {
    if (!puede(usuario, 'facturacion')) return error('Sin acceso a este módulo', 403);
    if (!(await notasVenta.tablaLista(env))) {
      return json({ sin_migracion: true, migracion: notasVenta.MIGRACION,
                    aviso: `Falta aplicar la migración ${notasVenta.MIGRACION} en Supabase.` }, 503);
    }
    if (metodo === 'GET') return json(await notasVenta.listar(env));
    if (metodo === 'POST') {
      const r = await notasVenta.crear(env, usuario.usuario, usuario.nombre, cuerpo);
      return r.error ? error(r.error, r.status) : json(r, 201);
    }
    return error('Ruta no encontrada', 404);
  }

  /**
   * Contabilidad (09-12-2026): lo que dice el Sistema Contable, leído con su
   * API al abrir la pantalla. La abre facturación, igual que Cobranza. Las
   * cifras no se guardan; lo que se guarda es la clasificación de gastos y las
   * provisiones del flujo de caja. Ver src/contabilidad.js.
   */
  if (ruta === '/contabilidad/datos' || ruta === '/contabilidad/flujo') {
    if (!puede(usuario, 'facturacion')) return error('Sin acceso a este módulo', 403);
    if (ruta === '/contabilidad/datos' && metodo === 'GET') {
      if (!contab.configurada(env)) {
        return json({ sin_token: true,
                      aviso: 'Falta el token del Sistema Contable (secreto SC_API_TOKEN del Worker). Ver COMO-ACTIVAR-CONTABILIDAD.md.' }, 503);
      }
      return json(await contab.datos(env, { anio: url.searchParams.get('anio'),
                                            refrescar: url.searchParams.get('refrescar') === '1' }));
    }
    if (ruta === '/contabilidad/flujo') {
      if (!(await contab.tablaLista(env))) {
        return json({ sin_migracion: true, migracion: contab.MIGRACION,
                      aviso: `Falta aplicar la migración ${contab.MIGRACION} en Supabase.` }, 503);
      }
      if (metodo === 'GET') return json(await contab.leerFlujo(env));
      if (metodo === 'PUT') return json(await contab.guardarFlujo(env, usuario.usuario, cuerpo));
    }
    return error('Ruta no encontrada', 404);
  }

  /**
   * Registros: clientes y proveedores (07-12-2026). Los abre el permiso
   * `maestros`, que se reparte en Sistema → Usuarios. La nota de venta crea
   * al cliente que no esté con /maestros/clientes/desde-nota, para lo que
   * basta facturación. Ver src/maestros.js.
   */
  if (ruta.startsWith('/maestros/')) {
    const resp = (r, ok = 200) => (r.error ? error(r.error, r.status) : json(r, ok));
    const yo = usuario.usuario;
    if (!(await maestros.tablaLista(env))) {
      return json({ sin_migracion: true, migracion: maestros.MIGRACION,
                    aviso: `Falta aplicar la migración ${maestros.MIGRACION} en Supabase.` }, 503);
    }
    if (ruta === '/maestros/clientes/desde-nota' && metodo === 'POST') {
      if (!puede(usuario, 'facturacion') && !puede(usuario, 'maestros')) {
        return error('Sin acceso a este módulo', 403);
      }
      return resp(await maestros.crearDesdeNota(env, yo, cuerpo));
    }
    if (!puede(usuario, 'maestros')) return error('Sin acceso a este módulo', 403);
    const mM = ruta.match(/^\/maestros\/(clientes|proveedores)(?:\/(\d+|importar))?$/);
    if (!mM) return error('Ruta no encontrada', 404);
    const [, tipo, resto] = mM;
    if (!resto && metodo === 'GET') return json(await maestros.listar(env, tipo));
    if (!resto && metodo === 'POST') return resp(await maestros.crear(env, yo, tipo, cuerpo), 201);
    if (resto === 'importar' && metodo === 'POST') return resp(await maestros.importar(env, yo, tipo, cuerpo.filas));
    if (resto && resto !== 'importar' && metodo === 'PATCH') {
      return resp(await maestros.editar(env, yo, tipo, Number(resto), cuerpo));
    }
    return error('Ruta no encontrada', 404);
  }

  if (ruta === '/activos' || ruta.startsWith('/activos/')) {
    if (!puede(usuario, 'documentos') && !puede(usuario, 'rrhh')) {
      return error('Sin acceso a este módulo', 403);
    }
    const sub = ruta.replace(/^\/activos/, '') || '/';

    if (!(await activos.tablasListas(env))) {
      return json({ sin_migracion: true, aviso: activos.avisoMigracion(),
                    migracion: activos.MIGRACION }, 503);
    }

    if (sub === '/' && metodo === 'GET') {
      const p = url.searchParams;
      return json({
        articulos: await activos.catalogo(env),
        entregas: await activos.listarEntregas(env, {
          trabajador: p.get('trabajador'), estado: p.get('estado') || 'entregado',
        }),
        panel: await activos.panelActivos(env),
      });
    }

    if (sub === '/articulos' && metodo === 'POST') {
      const r = await activos.crearArticulo(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }

    let mA = sub.match(/^\/articulos\/(\d+)$/);
    if (mA && metodo === 'PATCH') {
      const r = await activos.editarArticulo(env, usuario.usuario, Number(mA[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    mA = sub.match(/^\/articulos\/(\d+)\/stock$/);
    if (mA && metodo === 'POST') {
      const r = await activos.ajustarStock(env, usuario.usuario, Number(mA[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    if (sub === '/entregas' && metodo === 'POST') {
      const r = await activos.entregar(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }

    mA = sub.match(/^\/entregas\/(\d+)$/);
    if (mA && metodo === 'PATCH') {
      const r = await activos.cerrarEntrega(env, usuario.usuario, Number(mA[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    return error('Ruta no encontrada', 404);
  }

  if (ruta === '/documentos' || ruta.startsWith('/documentos/')) {
    if (!puede(usuario, 'documentos') && !puede(usuario, 'rrhh')) {
      return error('Sin acceso a este módulo', 403);
    }
    const sub = ruta.replace(/^\/documentos/, '') || '/';

    // Si la migración no corrió, se dice con el nombre del archivo y el resto
    // del sistema sigue andando. Nadie las aplica solo desde el 14-10-2026.
    if (!(await docs.tablasListas(env))) {
      return json({ sin_migracion: true, aviso: docs.avisoMigracion(),
                    migracion: docs.MIGRACION }, 503);
    }

    const puedeLaboral = puede(usuario, 'rrhh');

    // ------------------------------------------ carpeta para la mandante
    // La ficha en PDF y los papeles de cada persona marcada. Lo abren RRHH y
    // Prevención: ver src/mandante.js.
    if (sub === '/mandante/personas' && metodo === 'GET') {
      return json({ personas: await buscar(env,
        'v_personal?select=id,nombre,rut,cargo,instalacion_id,instalacion&activo=is.true&order=nombre.asc') });
    }
    if (sub === '/mandante/fichas' && metodo === 'POST') {
      const r = await mandante.fichas(env, cuerpo.ids);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    const mMand = sub.match(/^\/mandante\/archivo\/(\d+)$/);
    if (mMand && metodo === 'GET') {
      const a = await mandante.archivo(env, Number(mMand[1]));
      if (!a) return error('Ese documento no tiene archivo cargado', 404);
      return new Response(a.contenido, { headers: {
        'content-type': a.archivo_tipo || 'application/octet-stream',
        'content-disposition': arch.comoAdjunto(a.archivo_nombre || 'documento'),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store, private',
        ...soloHttps(),
      } });
    }

    if (sub === '/catalogos' && metodo === 'GET') {
      const c = await docs.catalogos(env);
      return json({
        ...c,
        // Las laborales se muestran igual, apagadas y con el motivo: esconder
        // una pantalla hace que la gente crea que el sistema no la tiene.
        puede_laboral: puedeLaboral,
        // Quién puede corregir los datos de la empresa. Hoy es la misma cuenta
        // que puede lo laboral, pero se manda aparte porque es otra pregunta:
        // si mañana cambia una, la pantalla no tiene que adivinar cuál.
        puede_empresa: puedeLaboral,
        personas: puedeLaboral
          ? await buscar(env, 'v_personal?select=id,nombre,rut,cargo&activo=is.true&order=nombre.asc')
          : [],
        migracion_anexo: docs.MIGRACION_ANEXO,
        migracion_finiquito: docs.MIGRACION_FINIQUITO,
        // Para el finiquito: las causales con su glosa, y cuáles esta
        // plantilla no sabe redactar. Van acá y no se leen de `/rrhh/catalogos`
        // porque a Documentos entra el prevencionista, que no tiene esa puerta.
        causales: puedeLaboral ? rrhh.CAUSALES : {},
        causales_sin_finiquito: docs.CAUSALES_SIN_FINIQUITO,
        // Un finiquito se le hace, justamente, a quien ya se dio de baja:
        // `personas` trae solo a los activos y sin esto la persona a
        // finiquitar no aparecía en el desplegable.
        personas_bajas: puedeLaboral
          ? await buscar(env, 'v_personal?select=id,nombre,rut,cargo&activo=is.false&order=nombre.asc')
          : [],
        // Para el anexo: a qué instalación se traslada. Van las activas, que
        // son a las que se puede mandar a alguien; una dada de baja sigue
        // nombrada en los contratos viejos y no tiene por qué ofrecerse.
        instalaciones: puedeLaboral
          ? await buscar(env, 'instalaciones?select=id,nombre,direccion,comuna,region'
                              + '&activa=is.true&order=nombre.asc')
          : [],
      });
    }

    // Los datos de la empresa: la razón social con que se firma, el
    // representante, el domicilio. Entran en todos los contratos, así que los
    // corrige Recursos Humanos y no cualquiera que pueda generar un documento:
    // operaciones genera el arriendo de camioneta y no tiene por qué cambiar
    // con qué razón social se firman los contratos de trabajo.
    if (sub === '/empresa' && metodo === 'POST') {
      if (!puedeLaboral) {
        return error('Los datos de la empresa los corrige Recursos Humanos', 403);
      }
      const r = await docs.guardarEmpresa(env, usuario.usuario, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    // El contrato vigente de una persona, que es contra lo que se arma un
    // anexo: la pantalla necesita mostrar qué dice hoy al lado de cada cosa
    // que se va a cambiar. Pide `rrhh` porque trae el sueldo.
    if (sub === '/contrato' && metodo === 'GET') {
      if (!puedeLaboral) {
        return error('El contrato lo ve Recursos Humanos', 403);
      }
      const id = Number(url.searchParams.get('trabajador_id'));
      if (!id) return error('Falta la persona', 400);
      // Por omisión, el vigente: es lo que el anexo necesita, y un anexo no
      // modifica un contrato cerrado. El finiquito pide `cualquiera=1` porque
      // se emite casi siempre con el término ya registrado.
      const cualquiera = url.searchParams.get('cualquiera') === '1';
      let contrato = await primero(env,
        `contratos?select=*&trabajador_id=eq.${id}&estado=eq.vigente&order=fecha_inicio.desc`);
      if (!contrato && cualquiera) {
        contrato = await primero(env,
          `contratos?select=*&trabajador_id=eq.${id}&order=fecha_inicio.desc,id.desc`);
      }
      return json({ contrato: contrato || null });
    }

    if (sub === '/' && metodo === 'GET') {
      return json({ documentos: await docs.listar(env, {
        trabajador_id: url.searchParams.get('trabajador_id'),
        estado: url.searchParams.get('estado'),
      }) });
    }

    // Lo que espera la firma de la empresa, para José y Joaquín. Al resto se
    // le contesta que no le corresponde verlo, sin la lista.
    if (sub === '/por-firmar-empresa' && metodo === 'GET') {
      const quienes = String(env.FIRMA_EMPRESA_USUARIOS || '').split(',')
        .map((u) => u.trim().toLowerCase()).filter(Boolean);
      if (!quienes.includes(String(usuario.usuario).toLowerCase())) {
        return json({ visible: false, documentos: [] });
      }
      return json({ visible: true, documentos: await docs.porFirmarEmpresa(env) });
    }

    // La firma guardada de quien firma por la empresa (28-12-2026). La ve y
    // la cambia solo su dueño; nadie más puede leer el trazo de otro.
    if (sub === '/mi-firma-empresa') {
      if (metodo === 'GET') return json(await prev.estadoFirmaEmpresa(env, usuario.usuario));
      if (metodo === 'PUT') {
        const r = await prev.guardarFirmaEmpresa(env, usuario.usuario, usuario.nombre, cuerpo);
        if (r.error) return error(r.error, r.status);
        return json(r);
      }
      if (metodo === 'DELETE') {
        const r = await prev.olvidarFirmaEmpresa(env, usuario.usuario);
        if (r.error) return error(r.error, r.status);
        return json(r);
      }
    }

    // ------------------------------------------- prevención de riesgos
    //
    // Acá no se arma nada: la prevencionista sube el PDF que ya tiene hecho y
    // marca a quiénes se lo manda. Es la puerta de este módulo, `documentos`,
    // que es justamente el único permiso del prevencionista: no hace falta
    // `rrhh` porque un IRL no lleva sueldos adentro.
    if (sub === '/prevencion' || sub.startsWith('/prevencion/')) {
      if (!(await prev.tablasListas(env))) {
        return json({ sin_migracion: true, aviso: prev.avisoMigracion(),
                      migracion: prev.MIGRACION }, 503);
      }

      if (sub === '/prevencion' && metodo === 'GET') {
        // La carpeta puede no estar —es otra migración— y en ese caso la
        // pantalla la muestra apagada con el nombre del archivo, mientras
        // mandar a firmar sigue andando igual.
        const hayCarpeta = await prev.carpetaLista(env);
        // La biblioteca es otra migración, así que puede faltar sola: sin ella
        // se sigue subiendo el PDF en cada envío, que es lo de antes.
        const hayGuardados = await prev.guardadosListos(env);
        const [tipos, personas, envios, instalaciones, carpeta, vence, biblioteca] = await Promise.all([
          prev.tipos(env), prev.destinatarios(env), prev.listarEnvios(env),
          buscar(env, 'instalaciones?select=id,nombre&activa=is.true&order=nombre.asc'),
          hayCarpeta ? prev.carpeta(env, {
            instalacion: url.searchParams.get('instalacion'),
            incluirBajas: url.searchParams.get('bajas') === 'si',
          }) : [],
          prev.porVencer(env),
          hayGuardados ? prev.guardados(env, {
            incluirBajas: url.searchParams.get('bajas_guardados') === 'si',
          }) : [],
        ]);
        // Las personas van con nombre, RUT, cargo e instalación y nada más.
        // El prevencionista necesita saber a quién entregarle el papel; el
        // sueldo y la cuenta bancaria no son parte de esa pregunta, y por eso
        // esto no pasa por /catalogos, que los deja ver a quien tiene `rrhh`.
        return json({
          tipos, personas, envios, instalaciones, carpeta,
          clases: prev.CLASES,
          por_vencer: vence,
          carpeta_lista: hayCarpeta,
          aviso_carpeta: hayCarpeta ? null : prev.avisoCarpeta(),
          migracion_carpeta: prev.MIGRACION_CARPETA,
          guardados: biblioteca,
          guardados_listos: hayGuardados,
          aviso_guardados: hayGuardados ? null : prev.avisoGuardados(),
          // La opción de firmar como prevencionista: solo la ve quien está en
          // FIRMA_PREVENCION_USUARIOS. Al resto no le llega ni la casilla.
          firma_prevencion: await prev.estadoFirmaRelator(env, usuario.usuario),
        });
      }

      // Su firma guardada: se dibuja una vez y se reemplaza cuando quiera.
      // Ponerla en un documento es otra cosa, y pasa solo al confirmar un envío.
      if (sub === '/prevencion/mi-firma' && metodo === 'PUT') {
        const r = await prev.guardarMiFirma(env, usuario.usuario, cuerpo);
        if (r.error) return error(r.error, r.status);
        return json(r);
      }

      // ------------------------------------------ la biblioteca
      //
      // Un documento que se sube una vez y se manda las veces que haga falta.
      // El IRL de la empresa son 34 hojas y 5,5 MB: subirlo en cada envío era
      // el trámite que hacía que no se mandara.
      if (sub === '/prevencion/guardados' && metodo === 'POST') {
        if (!(await prev.guardadosListos(env))) return error(prev.avisoGuardados(), 503);
        let forma;
        try {
          forma = await request.formData();
        } catch {
          return error('No llegó el formulario con el archivo', 400);
        }
        const archivo = forma.get('archivo');
        if (!archivo || typeof archivo.arrayBuffer !== 'function') {
          return error('No llegó ningún archivo', 400);
        }
        if (Number(archivo.size || 0) > arch.MAX_BYTES) {
          return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`, 413);
        }
        let datos = {};
        try {
          datos = JSON.parse(String(forma.get('datos') || '{}'));
        } catch {
          return error('Los datos del documento llegaron mal', 400);
        }
        const bytes = new Uint8Array(await archivo.arrayBuffer());
        const r = await prev.guardarDocumento(env, usuario.usuario,
          { bytes, nombre: archivo.name }, datos);
        if (r.error) return error(r.error, r.status);
        return json(r, 201);
      }

      const mGuardado = sub.match(/^\/prevencion\/guardados\/(\d+)(\/[a-z]+)?$/);
      if (mGuardado) {
        if (!(await prev.guardadosListos(env))) return error(prev.avisoGuardados(), 503);
        const id = Number(mGuardado[1]);
        const accion = mGuardado[2] || '';

        if (accion === '/archivo' && metodo === 'GET') {
          return responderPdfDocumento(env, await prev.filaGuardada(env, id));
        }
        // Acá se cambia dónde va la firma. El archivo no se reemplaza nunca:
        // un PDF distinto es otro documento, y lo ya firmado quedaría
        // apuntando a un papel que nadie leyó.
        if (!accion && metodo === 'PATCH') {
          const r = await prev.editarGuardado(env, usuario.usuario, id, cuerpo);
          if (r.error) return error(r.error, r.status);
          return json(r);
        }
        if (accion === '/baja' && metodo === 'POST') {
          const r = await prev.darDeBajaGuardado(env, usuario.usuario, id, cuerpo.motivo);
          if (r.error) return error(r.error, r.status);
          return json(r);
        }
      }

      // ------------------------------------------------- la carpeta
      if (sub === '/prevencion/carpeta' && metodo === 'POST') {
        if (!(await prev.carpetaLista(env))) return error(prev.avisoCarpeta(), 503);
        let forma;
        try {
          forma = await request.formData();
        } catch {
          return error('No llegó el formulario con el archivo', 400);
        }
        const archivo = forma.get('archivo');
        if (!archivo || typeof archivo.arrayBuffer !== 'function') {
          return error('No llegó ningún archivo', 400);
        }
        if (Number(archivo.size || 0) > arch.MAX_BYTES) {
          return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB.`, 413);
        }
        let datos = {};
        try {
          datos = JSON.parse(String(forma.get('datos') || '{}'));
        } catch {
          return error('Los datos del documento llegaron mal', 400);
        }
        const bytes = new Uint8Array(await archivo.arrayBuffer());
        const r = await prev.guardarEnCarpeta(env, usuario.usuario,
          { bytes, nombre: archivo.name }, datos);
        if (r.error) return error(r.error, r.status);
        return json(r, 201);
      }

      const mCarpeta = sub.match(/^\/prevencion\/carpeta\/(\d+)(\/[a-z]+)?$/);
      if (mCarpeta) {
        if (!(await prev.carpetaLista(env))) return error(prev.avisoCarpeta(), 503);
        const id = Number(mCarpeta[1]);
        const accion = mCarpeta[2] || '';

        // El archivo sale por acá, como todos: el bucket es privado y la
        // sesión se mira en cada pasada.
        if (accion === '/archivo' && metodo === 'GET') {
          return responderPdfDocumento(env, await prev.filaDeCarpeta(env, id));
        }
        if (accion === '/baja' && metodo === 'POST') {
          const r = await prev.darDeBajaDeCarpeta(env, usuario.usuario, id, cuerpo.motivo);
          if (r.error) return error(r.error, r.status);
          return json(r);
        }
      }

      if (sub === '/prevencion' && metodo === 'POST') {
        let forma;
        try {
          forma = await request.formData();
        } catch {
          return error('No llegó el formulario con el archivo', 400);
        }
        let datos = {};
        try {
          datos = JSON.parse(String(forma.get('datos') || '{}'));
        } catch {
          return error('Los datos del envío llegaron mal', 400);
        }
        // Un envío desde la biblioteca **no trae archivo**: el PDF ya está
        // subido y se reusa. Exigirlo acá era pedirle a la prevencionista que
        // volviera a cargar el mismo IRL de 34 hojas, que es justo lo que la
        // biblioteca existe para evitar.
        const archivo = forma.get('archivo');
        const desdeBiblioteca = Number(datos?.guardado_id) > 0;
        if (!desdeBiblioteca && (!archivo || typeof archivo.arrayBuffer !== 'function')) {
          return error('No llegó ningún archivo', 400);
        }
        // El tamaño se mira antes de leer los bytes, igual que en la subida de
        // documentos de RRHH: un archivo de cien megas no puede llegar a
        // cargarse en memoria para después rechazarlo.
        if (archivo && Number(archivo.size || 0) > arch.MAX_BYTES) {
          return error(`El archivo pesa más de ${Math.round(arch.MAX_BYTES / 1048576)} MB. `
            + 'Guárdelo con menos resolución o divídalo.', 413);
        }
        const bytes = archivo && typeof archivo.arrayBuffer === 'function'
          ? new Uint8Array(await archivo.arrayBuffer()) : null;
        // Desde dónde y con qué se mandó: es parte de la firma de la
        // prevencionista, si la pone. Igual que en cualquier otra firma.
        let huella = null;
        try { huella = await huellaDe(ipDe(request), env); } catch { /* no bota el envío */ }
        const r = await prev.enviar(env, usuario.usuario,
          { bytes, nombre: (archivo && archivo.name) || datos.archivo }, datos,
          { ip_huella: huella,
            agente: (request.headers.get('user-agent') || '').slice(0, 300) || null });
        if (r.error) return json({ error: r.error, omitidos: r.omitidos }, r.status);
        return json(r, 201);
      }

      // Por trabajador: qué se le mandó, qué firmó y qué le falta. Con los
      // mismos datos de la gente que el resto de la pantalla (nombre, RUT,
      // cargo e instalación), nada de sueldos.
      if (sub === '/prevencion/trabajadores' && metodo === 'GET') {
        return json({ trabajadores: await prev.documentosPorTrabajador(env, {
          trabajador: url.searchParams.get('trabajador') || '',
          instalacion: url.searchParams.get('instalacion') || '',
        }) });
      }

      // La prevencionista firma un envío que ya salió sin su firma.
      const mFirmaPrev = sub.match(/^\/prevencion\/([a-f0-9]{8,40})\/firmar-prevencionista$/);
      if (mFirmaPrev && metodo === 'POST') {
        let huella = null;
        try { huella = await huellaDe(ipDe(request), env); } catch { /* no bota la firma */ }
        const r = await prev.firmarEnvioComoPrevencionista(env, usuario.usuario, mFirmaPrev[1], cuerpo,
          { ip_huella: huella, agente: (request.headers.get('user-agent') || '').slice(0, 300) || null });
        if (r.error) return error(r.error, r.status);
        return json(r);
      }

      const mEnvio = sub.match(/^\/prevencion\/([a-f0-9]{8,40})$/);
      if (mEnvio && metodo === 'GET') {
        return json({ documentos: await prev.verEnvio(env, mEnvio[1]) });
      }

      return error('Ruta no encontrada', 404);
    }

    // Vista previa: arma y devuelve, no escribe. La oficina tiene que poder
    // leer el contrato entero antes de congelarlo, porque después no se edita.
    if (sub === '/vista-previa' && metodo === 'POST') {
      const r = await docs.generar(env, usuario.usuario, cuerpo,
                                   { guardar: false, puedeLaboral });
      if (r.error) return error(r.error, r.status);
      return json(r);
    }

    if (sub === '/' && metodo === 'POST') {
      const r = await docs.generar(env, usuario.usuario, cuerpo,
                                   { guardar: true, puedeLaboral });
      // Un documento con campos en blanco vuelve con la vista previa adentro,
      // para que la pantalla pueda mostrar qué quedó sin llenar en vez de solo
      // decir que no se pudo.
      if (r.error) return json({ error: r.error, vista_previa: r.vista_previa }, r.status);
      return json(r, 201);
    }

    const mDoc = sub.match(/^\/(\d+)(\/[a-z]+)?$/);
    if (mDoc) {
      const id = Number(mDoc[1]);
      const accion = mDoc[2] || '';
      const d = await docs.ver(env, id);
      if (!d) return error('Ese documento no existe', 404);
      if (d.clase === 'laboral' && !puedeLaboral) {
        return error('Los documentos laborales los ve Recursos Humanos', 403);
      }

      if (!accion && metodo === 'GET') return json({ documento: d });

      // El PDF de los que llegaron como archivo (prevención). El de los de
      // plantilla se arma en la pantalla desde el cuerpo congelado, que es
      // otra cosa: acá se devuelve el papel tal como se subió.
      if (accion === '/archivo' && metodo === 'GET') {
        const fila = await primero(env, 'documentos_generados'
          + `?select=archivo_ruta,archivo_tipo,archivo_nombre&id=eq.${id}`);
        return responderPdfDocumento(env, fila);
      }

      // La firma de la empresa. Va con el nombre y el RUT del representante
      // legal, que salen de `datos_empresa`, y queda anotado qué cuenta la
      // puso: quien firma por la empresa la obliga, y eso tiene que tener
      // nombre. Ajustar quién puede hacerlo es parte de los permisos por
      // persona, que lleva otra sesión.
      if (accion === '/firma' && metodo === 'POST') {
        const empresa = await docs.catalogos(env);
        const dato = (c) => empresa.empresa.find((e) => e.codigo === c)?.valor || null;
        // Con la firma guardada, el trazo lo pone el servidor desde la fila
        // del propio usuario: no se acepta una imagen de otra cuenta.
        let datosFirma = cuerpo;
        if (cuerpo.usar_guardada === true) {
          const g = await prev.imagenGuardadaEmpresa(env, usuario.usuario);
          if (g.error) return error(g.error, g.status);
          datosFirma = { ...cuerpo, imagen: g.imagen };
        }
        const r = await docs.firmar(env, request, id, {
          rol: 'empleador', origen: 'panel', quien: usuario.usuario,
          nombre: dato('representante'), rut: dato('representante_rut'),
        }, datosFirma);
        if (r.error) return error(r.error, r.status);
        return json(r, 201);
      }

      if (accion === '/anular' && metodo === 'POST') {
        const r = await docs.anular(env, usuario.usuario, id, cuerpo.motivo);
        if (r.error) return error(r.error, r.status);
        return json(r);
      }

      // Deja el documento firmado colgando de la ficha de la persona. El PDF
      // lo sube después la pantalla por /rrhh/documentos/:id/archivo, que ya
      // existe y ya revisa los bytes: no hay un segundo almacenamiento.
      if (accion === '/archivar' && metodo === 'POST') {
        const r = await docs.archivar(env, usuario.usuario, id);
        if (r.error) return error(r.error, r.status);
        return json(r, 201);
      }

      // Lleva al contrato lo que el anexo modifica. Exige `rrhh` y no basta
      // con `documentos`: acá se está escribiendo el sueldo y el lugar de
      // trabajo de una persona, no generando un papel.
      if (accion === '/aplicar' && metodo === 'POST') {
        if (!puedeLaboral) {
          return error('Modificar un contrato es de Recursos Humanos', 403);
        }
        const r = await docs.aplicarCambios(env, usuario.usuario, id);
        if (r.error) return error(r.error, r.status);
        return json(r);
      }
    }

    return error('Ruta no encontrada', 404);
  }

  if (!puede(usuario, 'facturacion')) return error('Sin acceso a este módulo', 403);

  if (ruta === '/panel' && metodo === 'GET') {
    await ponerCiclosAlDia(env);
    return json(await panel(env));
  }

  // Instalaciones: el catálogo que alimenta los desplegables de toda la app.
  // Se edita acá para no tener que entrar a la base a corregir un nombre.
  if (ruta === '/instalaciones' && metodo === 'GET') {
    // Se lee la tabla y no `v_instalaciones`: esa vista nombra sus columnas una
    // por una y no trae `direccion`, así que con la vista la calle no se podría
    // mostrar ni corregir aunque la columna exista. Rehacer la vista pedía una
    // migración, y en este proyecto una migración no se aplica sola: la
    // pantalla quedaría muerta esperando que alguien pegue SQL.
    //
    // El nombre del cliente se pega con una segunda consulta en vez de con un
    // `embed` de PostgREST, igual que hace `panel()` con los extras sueltos:
    // son cuatro clientes, la consulta no se nota, y así no hay una sintaxis
    // que solo se pueda probar contra la base de verdad.
    const [inst, clientes, servicios, extras] = await Promise.all([
      buscar(env, 'instalaciones?select=*&order=nombre.asc'),
      buscar(env, 'clientes?select=id,nombre'),
      buscar(env, 'servicios?select=instalacion_id,activo'),
      buscar(env, 'extras?select=instalacion_id'),
    ]);
    const nombreCliente = new Map(clientes.map((c) => [c.id, c.nombre]));
    for (const i of inst) i.cliente = nombreCliente.get(i.cliente_id) || 'Sin cliente asignado';
    const cuenta = (filas, campo) => {
      const m = new Map();
      for (const f of filas) m.set(f[campo], (m.get(f[campo]) || 0) + 1);
      return m;
    };
    const cs = cuenta(servicios, 'instalacion_id');
    const ce = cuenta(extras, 'instalacion_id');
    return json({
      instalaciones: inst.map((i) => ({
        ...i,
        servicios: cs.get(i.id) || 0,
        extras: ce.get(i.id) || 0,
      })),
    });
  }

  // Alta directa, sin pasar por un servicio: hay parques que se cargan antes
  // de tener nada contratado, para dejarlos listos.
  if (ruta === '/instalaciones' && metodo === 'POST') {
    const inst = await resolverInstalacion(env, usuario, cuerpo);
    if (inst.error) return error(inst.error, inst.status || 400);
    // Si ya existía se devuelve esa misma en vez de crear una repetida, pero
    // hay que decirlo: si no, quien la cargó cree que agregó una nueva.
    return json({ ok: true, id: inst.id, ya_existia: inst.ya_existia === true }, 201);
  }

  const mInst = ruta.match(/^\/instalaciones\/(\d+)$/);
  if (mInst && metodo === 'PATCH') {
    const id = Number(mInst[1]);
    const actual = await primero(env, `instalaciones?select=*&id=eq.${id}`);
    if (!actual) return error('Esa instalación no existe', 404);

    const campos = {};
    if ('nombre' in cuerpo) {
      const n = (cuerpo.nombre || '').trim();
      if (!n) return error('Falta el nombre de la instalación');
      if (n.length > 160) return error('El nombre de la instalación es demasiado largo');
      campos.nombre = n;
    }
    // `direccion` es la calle y el número, y es la que va en la cláusula
    // PRIMERO del contrato de trabajo. Sin ella el sistema se niega a generar
    // el contrato, así que tiene que poder escribirse desde la pantalla.
    for (const k of ['direccion', 'comuna', 'region']) {
      if (k in cuerpo) campos[k] = (cuerpo[k] || '').trim().slice(0, 200) || null;
    }
    if ('activa' in cuerpo) campos.activa = !!cuerpo.activa;

    let cliente_id = actual.cliente_id;
    if ('cliente' in cuerpo && (cuerpo.cliente || '').trim()) {
      const cl = await resolverCliente(env, usuario, cuerpo.cliente);
      cliente_id = cl.id;
      if (cl.id !== actual.cliente_id) campos.cliente_id = cl.id;
    }

    // Dos instalaciones del mismo cliente no pueden llamarse igual: la base lo
    // rechazaría con un error ilegible, así que se avisa antes y con nombre.
    const nombreFinal = campos.nombre ?? actual.nombre;
    const choca = await primero(env,
      `instalaciones?select=id,nombre&cliente_id=eq.${cliente_id}&nombre=eq.${encodeURIComponent(nombreFinal)}&id=neq.${id}`);
    if (choca) {
      return error(`Ese cliente ya tiene una instalación llamada "${choca.nombre}". Use otro nombre o únalas a mano.`, 409);
    }

    if (!Object.keys(campos).length) return error('No hay nada que cambiar');

    await actualizar(env, `instalaciones?id=eq.${id}`, campos);
    await anotar(env, usuario.usuario, 'instalacion', id, 'editada',
                 Object.keys(campos).join(', '));
    return json({ ok: true });
  }

  // Los servicios continuos, con su instalación y en qué va cada uno.
  if (ruta === '/servicios' && metodo === 'GET') {
    // Igual que el panel: entrar por acá también endereza lo que esté torcido,
    // así da lo mismo por qué pestaña se empiece.
    await ponerCiclosAlDia(env);
    const [servicios, ciclos] = await Promise.all([
      buscar(env, 'servicios?select=*,instalaciones(nombre,comuna,clientes(nombre))&order=activo.desc,nombre.asc'),
      buscar(env, 'ciclos?select=servicio_id,numero,estado,desde,hasta'),
    ]);
    const porServicio = new Map();
    for (const c of ciclos) {
      if (!porServicio.has(c.servicio_id)) porServicio.set(c.servicio_id, []);
      porServicio.get(c.servicio_id).push(c);
    }
    const cuenta = new Map();
    for (const s of servicios) {
      const suyos = porServicio.get(s.id) || [];
      const n = { total: suyos.length, cerrados: 0, abiertos: 0,
                  descuadrados: 0, congeladas: 0 };
      for (const c of suyos) {
        if (c.estado === 'cerrado') n.cerrados += 1; else n.abiertos += 1;
        // Periodos cuyas fechas no son las que corresponde al ciclo. Los que se
        // pueden mover ya los enderezó ponerCiclosAlDia; quedan contados los
        // que no, que son los que tienen OC o factura: el cliente tiene un
        // documento con esas fechas y el sistema no lo contradice solo.
        const esperado = periodoDe(s, c.numero);
        if (c.desde === esperado.desde && c.hasta === esperado.hasta) continue;
        if (fechasMovibles(c.estado)) n.descuadrados += 1; else n.congeladas += 1;
      }
      cuenta.set(s.id, n);
    }
    return json({
      servicios: servicios.map((s) => {
        const { instalaciones: i, ...resto } = s;
        const n = cuenta.get(s.id)
          || { total: 0, cerrados: 0, abiertos: 0, descuadrados: 0, congeladas: 0 };
        return {
          ...resto,
          instalacion: i?.nombre || '—',
          comuna: i?.comuna || null,
          cliente: i?.clientes?.nombre || '—',
          periodos: n.total, periodos_cerrados: n.cerrados, periodos_abiertos: n.abiertos,
          fechas_descuadradas: n.descuadrados, fechas_congeladas: n.congeladas,
        };
      }),
    });
  }

  // Editar un servicio ya creado.
  const mServicio = ruta.match(/^\/servicios\/(\d+)$/);
  if (mServicio && metodo === 'PATCH') {
    const id = Number(mServicio[1]);
    const actual = await primero(env, `servicios?select=*&id=eq.${id}`);
    if (!actual) return error('Ese servicio no existe', 404);

    const campos = {};
    if ('nombre' in cuerpo) {
      const n = (cuerpo.nombre || '').trim();
      if (!n) return error('Falta el nombre del servicio');
      campos.nombre = n;
    }
    if ('ciclo_tipo' in cuerpo) {
      if (!['mensual', 'dias'].includes(cuerpo.ciclo_tipo)) {
        return error('Ese tipo de ciclo no existe');
      }
      campos.ciclo_tipo = cuerpo.ciclo_tipo;
    }
    if ('dias_ciclo' in cuerpo) {
      const d = entero(cuerpo.dias_ciclo);
      if (d === null || d < 1 || d > 365) {
        return error('El ciclo debe ser un número de días entre 1 y 365');
      }
      campos.dias_ciclo = d;
    }
    if ('monto_neto' in cuerpo) {
      campos.monto_neto = cuerpo.monto_neto === '' || cuerpo.monto_neto === null
        ? null : entero(cuerpo.monto_neto);
      if (campos.monto_neto !== null && campos.monto_neto < 0) {
        return error('El monto no puede ser negativo');
      }
    }
    if ('activo' in cuerpo) campos.activo = !!cuerpo.activo;

    // La fecha de inicio solo se puede corregir mientras no haya periodos: con
    // periodos encima, moverla no los recalcula y dejaría el servicio diciendo
    // una cosa y su calendario otra.
    if ('fecha_inicio' in cuerpo && cuerpo.fecha_inicio !== actual.fecha_inicio) {
      if (!esFecha(cuerpo.fecha_inicio)) return error('La fecha de inicio no es válida');
      const ya = await primero(env, `ciclos?select=id&servicio_id=eq.${id}`);
      if (ya) {
        return error('Este servicio ya tiene periodos corriendo: la fecha de inicio no se puede mover sin rehacerlos. Dé de baja este servicio y cree uno nuevo con la fecha correcta.', 409);
      }
      campos.fecha_inicio = cuerpo.fecha_inicio;
    }

    if ('instalacion' in cuerpo || 'instalacion_id' in cuerpo) {
      const inst = await resolverInstalacion(env, usuario, cuerpo);
      if (inst.error) return error(inst.error, inst.status || 400);
      campos.instalacion_id = inst.id;

      // Si la instalación ya existía, resolverInstalacion devuelve la de antes
      // y no mira el cliente. Acá sí se corrige: el campo está en el formulario
      // de edición justamente para poder cambiarlo.
      const nombreCliente = (cuerpo.cliente || '').trim();
      if (nombreCliente) {
        const actualInst = await primero(env,
          `v_instalaciones?select=id,cliente&id=eq.${inst.id}`);
        if (actualInst && !mismoNombre(actualInst.cliente || '', nombreCliente)) {
          const cl = await resolverCliente(env, usuario, nombreCliente);
          await actualizar(env, `instalaciones?id=eq.${inst.id}`, { cliente_id: cl.id });
          await anotar(env, usuario.usuario, 'instalacion', inst.id, 'cambió de cliente',
                       `${actualInst.cliente} → ${cl.nombre}`);
        }
      }
    }

    if (!Object.keys(campos).length) return error('No hay nada que cambiar');

    await actualizar(env, `servicios?id=eq.${id}`, campos);
    await anotar(env, usuario.usuario, 'servicio', id, 'editado',
                 Object.keys(campos).join(', '));
    if (campos.activo !== false) await ponerCiclosAlDia(env);
    return json({ ok: true });
  }

  // Alta de un servicio continuo: acá se elige el día de inicio.
  if (ruta === '/servicios' && metodo === 'POST') {
    const { nombre, fecha_inicio, dias_ciclo, monto_neto } = cuerpo;
    if (!nombre?.trim()) return error('Falta el nombre del servicio');
    if (!esFecha(fecha_inicio)) return error('La fecha de inicio no es válida');

    const tipo = cuerpo.ciclo_tipo === 'dias' ? 'dias' : 'mensual';

    // Ausente significa "el de siempre"; un valor presente se valida tal cual,
    // nunca se corrige en silencio.
    const vacio = dias_ciclo === undefined || dias_ciclo === null || dias_ciclo === '';
    const dias = vacio ? 30 : entero(dias_ciclo);
    if (dias === null || dias < 1 || dias > 365) {
      return error('El ciclo debe ser un número de días entre 1 y 365');
    }

    const inst = await resolverInstalacion(env, usuario, cuerpo);
    if (inst.error) return error(inst.error, inst.status || 400);

    const [creado] = await insertar(env, 'servicios', {
      instalacion_id: inst.id, nombre: nombre.trim(),
      fecha_inicio, ciclo_tipo: tipo, dias_ciclo: dias, monto_neto: entero(monto_neto),
      creado_por: usuario.usuario,
    });

    await anotar(env, usuario.usuario, 'servicio', creado.id, 'creado',
                 `${creado.nombre} desde ${fecha_inicio}, ${
                   tipo === 'mensual' ? 'cobro mensual el día ' + fecha_inicio.slice(8)
                                      : 'ciclo de ' + dias + ' días'}`);
    await ponerCiclosAlDia(env);
    return json({ ok: true, id: creado.id }, 201);
  }

  // Registrar la OC y el folio. Acá vive la máquina de estados.
  const mCiclo = ruta.match(/^\/ciclos\/(\d+)$/);
  if (mCiclo && metodo === 'PATCH') {
    const id = Number(mCiclo[1]);
    const actual = await primero(env, `ciclos?select=*&id=eq.${id}`);
    if (!actual) return error('Ese periodo no existe', 404);

    const campos = {};
    for (const k of ['oc_numero', 'oc_fecha', 'factura_folio', 'factura_fecha', 'notas',
                     'pago_fecha', 'factoring', 'pago_notas']) {
      if (k in cuerpo) campos[k] = cuerpo[k] === '' ? null : cuerpo[k];
    }
    if ('monto_neto' in cuerpo) campos.monto_neto = entero(cuerpo.monto_neto);
    if ('pago_monto' in cuerpo) {
      campos.pago_monto = cuerpo.pago_monto === '' ? null : entero(cuerpo.pago_monto);
      if (campos.pago_monto !== null && campos.pago_monto < 0) {
        return error('El monto recibido no puede ser negativo');
      }
    }

    for (const k of ['oc_fecha', 'factura_fecha', 'pago_fecha']) {
      if (campos[k] && !esFecha(campos[k])) {
        const cual = k === 'oc_fecha' ? 'la OC' : k === 'factura_fecha' ? 'la factura' : 'el pago';
        return error(`La fecha de ${cual} no es válida`);
      }
    }

    if ('pago_estado' in cuerpo) {
      if (!['por_cobrar', 'pagado', 'factorizado'].includes(cuerpo.pago_estado)) {
        return error('Ese estado de pago no existe');
      }
      campos.pago_estado = cuerpo.pago_estado;
      // No se cobra lo que no se ha facturado: así el panel no miente.
      const folio = 'factura_folio' in campos ? campos.factura_folio : actual.factura_folio;
      if (campos.pago_estado !== 'por_cobrar' && !folio) {
        return error('Primero registre el folio de la factura: no se puede marcar como pagado algo que no se ha facturado');
      }
      if (campos.pago_estado !== 'por_cobrar') {
        const fecha = 'pago_fecha' in campos ? campos.pago_fecha : actual.pago_fecha;
        if (!fecha) return error('Indique la fecha en que entró la plata');
      } else {
        // Volver a "por cobrar" limpia lo que ya no corresponde.
        campos.pago_fecha = null;
        campos.pago_monto = null;
        campos.factoring = null;
      }
      if (campos.pago_estado !== 'factorizado') campos.factoring = null;
    }

    const fin = { ...actual, ...campos };
    // Cerrado solo cuando están los tres datos: N° de OC, fecha de OC y folio.
    let estado;
    if (fin.factura_folio && fin.oc_numero && fin.oc_fecha) estado = 'cerrado';
    else if (fin.oc_numero && fin.oc_fecha)                 estado = 'pendiente_facturacion';
    else if (diasEntre(fin.hasta, hoyISO()) >= 0)           estado = 'solicitar_oc';
    else                                                    estado = 'en_curso';
    campos.estado = estado;
    campos.actualizado_en = new Date().toISOString();

    await actualizar(env, `ciclos?id=eq.${id}`, campos);
    await anotar(env, usuario.email, 'ciclo', id, `estado: ${actual.estado} → ${estado}`,
                 JSON.stringify(campos));
    return json({ ok: true, estado });
  }

  // Servicios extraordinarios.
  if (ruta === '/extras' && metodo === 'POST') {
    const { fecha, tarifa_id, cantidad, detalle } = cuerpo;
    if (!esFecha(fecha)) return error('La fecha no es válida');
    const cant = Number(cantidad);
    if (!Number.isFinite(cant) || cant <= 0) return error('La cantidad debe ser mayor que cero');

    // La instalación se escribe. Muchos extras ocurren en parques donde no hay
    // un servicio permanente, así que exigir que ya existiera dejaba fuera
    // justo los trabajos sueltos que hay que cobrar aparte.
    const inst = await resolverInstalacion(env, usuario, cuerpo);
    if (inst.error) return error(inst.error, inst.status || 400);

    // El ítem puede salir del tarifario o escribirse a mano, y el precio del
    // tarifario se puede ajustar: hay servicios que se negocian caso a caso y
    // antes había que elegir el ítem más parecido y aceptar un monto que no
    // era el real.
    let t = null;
    if (entero(tarifa_id)) {
      t = await primero(env, `tarifas?select=*&id=eq.${entero(tarifa_id)}`);
      if (!t) return error('Ese ítem del tarifario no existe');
    }

    const nombreItem = (cuerpo.item || '').trim() || (t ? t.nombre : '');
    if (!nombreItem) {
      return error('Escriba qué se hizo, o elija un ítem del tarifario');
    }
    if (nombreItem.length > 200) return error('La descripción del ítem es demasiado larga');

    // El ítem se escribe, así que puede venir sin id aunque sea uno del
    // tarifario. Se busca por nombre para no perder de dónde salió el precio.
    if (!t) {
      const tarifas = await buscar(env, 'tarifas?select=*&activo=is.true');
      t = tarifas.find((x) => mismoNombre(x.nombre, nombreItem)) || null;
    }

    // Vacío significa "el de lista"; un valor presente se usa tal cual, aunque
    // sea cero: un servicio de cortesía también hay que dejarlo escrito.
    const dioPrecio = cuerpo.precio_unitario !== undefined
                   && cuerpo.precio_unitario !== null
                   && cuerpo.precio_unitario !== '';
    let precio;
    if (dioPrecio) {
      precio = entero(cuerpo.precio_unitario);
      if (precio === null || precio < 0) return error('El precio no es válido');
    } else if (t) {
      precio = Number(t.precio);
    } else {
      return error('Falta el precio del ítem');
    }

    // El periodo ya no se elige: lo decide la fecha del servicio. Elegirlo a
    // mano era un paso que se olvidaba, y un extra sin periodo es exactamente
    // la plata que se escapaba sin facturar.
    const periodo = await cicloDeLaFecha(env, inst.id, fecha);

    const neto = Math.round(precio * cant);
    const [creado] = await insertar(env, 'extras', {
      instalacion_id: inst.id,
      ciclo_id: periodo && periodo.estado !== 'cerrado' ? periodo.id : null,
      fecha, tarifa_id: t ? t.id : null, item: nombreItem, cantidad: cant,
      precio_unitario: precio, monto_neto: neto,
      detalle: detalle?.trim() || null, creado_por: usuario.usuario,
    });

    // Que el precio no sea el de lista no es un error, pero tiene que quedar
    // dicho: es justo lo que alguien va a querer revisar en seis meses.
    const ajuste = t && precio !== Number(t.precio)
      ? ` · precio ajustado, el de lista era ${t.precio}`
      : t ? '' : ' · ítem fuera del tarifario';
    await anotar(env, usuario.usuario, 'extra', creado.id, 'registrado',
                 `${nombreItem} x${cant} a ${precio} = ${neto} el ${fecha}${ajuste}`);

    // Decir dónde quedó, siempre. Un extra que cae en un periodo ya facturado
    // o en una instalación sin servicio queda suelto a propósito, y quien lo
    // registró tiene que enterarse en el momento, no un mes después.
    let nota;
    if (!periodo) {
      nota = 'Queda sin asignar: esa instalación no tiene ningún periodo que cubra esa fecha. Aparece en el panel para cobrarlo aparte.';
    } else if (periodo.estado === 'cerrado') {
      nota = `El periodo N°${periodo.numero} de esa fecha ya está facturado, así que queda sin asignar para cobrarlo aparte.`;
    }
    return json({
      ok: true, id: creado.id, monto_neto: neto,
      periodo: periodo && periodo.estado !== 'cerrado'
        ? { numero: periodo.numero, desde: periodo.desde, hasta: periodo.hasta } : null,
      nota,
    }, 201);
  }

  // Asignar un extra suelto a un periodo, para que se cobre.
  const mExtra = ruta.match(/^\/extras\/(\d+)$/);
  if (mExtra && metodo === 'PATCH') {
    const id = Number(mExtra[1]);
    const ciclo_id = cuerpo.ciclo_id === null || cuerpo.ciclo_id === ''
      ? null : entero(cuerpo.ciclo_id);
    if (ciclo_id !== null) {
      const c = await primero(env, `ciclos?select=id&id=eq.${ciclo_id}`);
      if (!c) return error('Ese periodo no existe', 404);
    }
    const filas = await actualizar(env, `extras?id=eq.${id}`, { ciclo_id });
    if (!filas.length) return error('Ese servicio extra no existe', 404);
    await anotar(env, usuario.email, 'extra', id, 'asignado a periodo', String(ciclo_id));
    return json({ ok: true });
  }

  if (ruta === '/contactos' && metodo === 'GET') {
    return json({ contactos: await buscar(env,
      'contactos?select=*&order=creado_en.desc&limit=300') });
  }

  const mContacto = ruta.match(/^\/contactos\/(\d+)$/);
  if (mContacto && metodo === 'PATCH') {
    const id = Number(mContacto[1]);
    const campos = { atendido_por: usuario.usuario, atendido_en: new Date().toISOString() };
    if ('estado' in cuerpo) {
      if (!['nuevo','contactado','cotizado','cerrado','descartado'].includes(cuerpo.estado)) {
        return error('Ese estado no existe');
      }
      campos.estado = cuerpo.estado;
    }
    if ('notas' in cuerpo) campos.notas = (cuerpo.notas || '').trim() || null;
    const filas = await actualizar(env, `contactos?id=eq.${id}`, campos);
    if (!filas.length) return error('Ese contacto no existe', 404);
    await anotar(env, usuario.usuario, 'contacto', id, 'actualizado', campos.estado || null);
    return json({ ok: true });
  }

  // Agenda del mes: lo que pasa y lo que hay que hacer, en fechas.
  if (ruta === '/agenda' && metodo === 'GET') {
    const mes = url.searchParams.get('mes') || hoyISO().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return error('Ese mes no es válido');
    const primerDia = mes + '-01';
    const [a, m] = mes.split('-').map(Number);
    const ultimoDia = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);

    const [ciclos, extras, cPrim, cUlt, ePrim, eUlt] = await Promise.all([
      // Un periodo entra en el mes si lo pisa, aunque empiece antes o termine
      // después: lo que interesa es qué está corriendo en esos días.
      buscar(env, `v_ciclos?select=*&desde=lte.${ultimoDia}&hasta=gte.${primerDia}`),
      buscar(env, `v_extras?select=*&fecha=gte.${primerDia}&fecha=lte.${ultimoDia}&order=fecha.asc`),
      // Hasta dónde llega lo que hay cargado, para que el selector de año
      // ofrezca años con algo adentro y no una lista infinita.
      primero(env, 'ciclos?select=desde&order=desde.asc'),
      primero(env, 'ciclos?select=hasta&order=hasta.desc'),
      primero(env, 'extras?select=fecha&order=fecha.asc'),
      primero(env, 'extras?select=fecha&order=fecha.desc'),
    ]);

    // Notas de venta: el día que se emitió (por facturar) y el día que vence
    // (por cobrar). Si la tabla todavía no existe, el calendario sigue igual.
    const notas = await buscar(env, 'notas_venta?select=id,numero,emision,vence,cliente_nombre,servicio,tipo,'
      + 'neto,total,condicion_pago,estado_facturacion,estado_cobro'
      + `&or=(and(emision.gte.${primerDia},emision.lte.${ultimoDia}),and(vence.gte.${primerDia},vence.lte.${ultimoDia}))`
      + '&estado_facturacion=neq.anulada&order=folio.asc').catch(() => []);

    const anios = [cPrim?.desde, cUlt?.hasta, ePrim?.fecha, eUlt?.fecha, hoyISO(), mes + '-01']
      .filter(Boolean).map((f) => Number(f.slice(0, 4)));

    return json({
      mes, primer_dia: primerDia, ultimo_dia: ultimoDia, hoy: hoyISO(),
      anio_desde: Math.min(...anios), anio_hasta: Math.max(...anios) + 1,
      ciclos: ciclos.map((c) => {
        const neto = Number(c.total_neto) || 0;
        return { ...c, total_neto: neto, iva: Math.round(neto * IVA),
                 total: neto + Math.round(neto * IVA) };
      }),
      extras,
      notas,
    });
  }

  if (ruta === '/bitacora' && metodo === 'GET') {
    const bitacora = await buscar(env, 'bitacora?select=*&order=id.desc&limit=100');
    return json({ bitacora });
  }

  return error('Ruta no encontrada', 404);
}

/**
 * La API de asistencia.seggarridos.com.
 *
 * Va aparte de `api()` a propósito: la sesión del guardia es de otro ámbito y
 * ni siquiera busca en la tabla `usuarios`. Un guardia no puede llegar al
 * panel aunque alguien se equivoque mañana en un permiso, porque por este
 * camino el panel no existe.
 */
async function apiAsistencia(request, env, url) {
  const ruta = url.pathname.replace(/^\/api\/asistencia/, '') || '/';
  const metodo = request.method;
  const cuerpo = metodo === 'POST' ? await request.json().catch(() => ({})) : {};
  const seguro = url.protocol === 'https:';

  if (ruta === '/sesion' && metodo === 'POST') {
    const r = await asis.ingresoGuardia(env, cuerpo.usuario, cuerpo.clave);
    if (r.error) return error(r.error, r.status);
    const cookie = await crearSesion(r.usuario, env, 'asistencia');
    await anotar(env, r.usuario.usuario, 'trabajador', r.usuario.id, 'ingresó a asistencia', null);
    return new Response(JSON.stringify({ ok: true, nombre: r.usuario.nombre }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'set-cookie': cookieSesion(cookie, duracionSesion('asistencia'), seguro, 'asistencia'),
        'cache-control': 'no-store', ...soloHttps(),
      },
    });
  }

  if (ruta === '/sesion' && metodo === 'DELETE') {
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'set-cookie': cookieBorrada(seguro, 'asistencia'),
        'cache-control': 'no-store', ...soloHttps(),
      },
    });
  }

  const nombre = await leerSesion(request, env, 'asistencia');
  if (!nombre) return error('Sin sesión', 401);
  const trabajador = await asis.trabajadorDeSesion(env, nombre);
  if (!trabajador) return error('Sin sesión', 401);   // dado de baja con la sesión abierta

  // Con la clave inicial sin cambiar, lo único permitido es cambiarla. El RUT
  // sirve para entregar la cuenta, no para quedarse: lo sabe cualquiera que
  // haya visto un contrato o una lista de turnos, y con él un compañero podría
  // marcarle la entrada al que todavía no llega.
  const debeCambiar = trabajador.debe_cambiar_clave === true;
  if (debeCambiar && ruta !== '/clave' && ruta !== '/yo') {
    return error('Tiene que cambiar su clave antes de marcar', 403);
  }

  if (ruta === '/yo' && metodo === 'GET') {
    if (debeCambiar) {
      return json({
        debe_cambiar_clave: true,
        trabajador: { nombre: trabajador.nombre, usuario: trabajador.usuario },
      });
    }
    return json(await asis.estadoGuardia(env, trabajador));
  }

  if (ruta === '/clave' && metodo === 'POST') {
    const r = await asis.cambiarClaveGuardia(env, trabajador, cuerpo.actual, cuerpo.nueva);
    if (r.error) return error(r.error, r.status);
    return json({ ok: true });
  }

  if (ruta === '/marca' && metodo === 'POST') {
    const r = await asis.marcar(env, trabajador, cuerpo);
    if (r.error) return error(r.error, r.status);
    return json({
      ok: true,
      tipo: r.marca.tipo,
      hora: r.hora ?? null,
      repetida: r.repetida === true,
      horas_turno: r.horas_turno ?? null,
      estado: await asis.estadoGuardia(env, trabajador),
    }, r.repetida ? 200 : 201);
  }

  // ------------------------------------------------ documentos por firmar
  //
  // Acá el guardia lee y firma sus contratos. Que esté detrás del mismo portón
  // que marcar turno no es casualidad: el bloqueo de más arriba impide usar
  // cualquier ruta mientras la cuenta siga con la clave inicial, y **eso es lo
  // que hace que esta firma valga algo**. Si el trabajador todavía anda con el
  // RUT de clave, la cuenta la podría estar usando un compañero, y una firma
  // puesta así no se podría defender ante nadie.
  //
  // Si la migración no corrió, se dice y el guardia sigue marcando turno igual:
  // marcar es lo que no puede fallar nunca.
  if (ruta === '/documentos' && metodo === 'GET') {
    if (!(await docs.tablasListas(env))) {
      return json({ documentos: [], sin_migracion: true, aviso: docs.avisoMigracion() });
    }
    return json({ documentos: await docs.porFirmarDe(env, trabajador.id) });
  }

  // ------------------------------------------------------------ vacaciones
  //
  // El guardia ve su saldo, pide y retira lo que todavía no le contestan.
  // Detrás del mismo portón que firmar: con la clave inicial no se llega acá.
  if (ruta === '/vacaciones' || ruta.startsWith('/vacaciones/')) {
    if (!(await vac.tablaLista(env))) return error(vac.avisoMigracion(), 503);
    const t = await primero(env, `trabajadores?select=id,nombre,usuario,fecha_ingreso,`
      + `feriado_saldo_inicial,feriado_saldo_al,anios_previos&id=eq.${trabajador.id}`);
    if (ruta === '/vacaciones' && metodo === 'GET') return json(await vac.estadoGuardia(env, t));
    if (ruta === '/vacaciones/calcular' && metodo === 'GET') {
      const c = vac.calcular(url.searchParams.get('desde'), url.searchParams.get('hasta'));
      return c ? json(c) : error('Fechas no válidas', 400);
    }
    if (ruta === '/vacaciones' && metodo === 'POST') {
      const r = await vac.solicitar(env, t, cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    const mRet = ruta.match(/^\/vacaciones\/(\d+)\/retirar$/);
    if (mRet && metodo === 'POST') {
      const r = await vac.retirar(env, t, Number(mRet[1]));
      if (r.error) return error(r.error, r.status);
      return json(r);
    }
    return error('Ruta no encontrada', 404);
  }

  // ----------------------------------------------------- mis liquidaciones
  //
  // Solo las suyas: cada ruta compara el dueño con la sesión, para que un id
  // cambiado a mano no sirva para ver el sueldo de otro.
  if (ruta === '/liquidaciones' || ruta.startsWith('/liquidaciones/')) {
    if (!(await liq.tablaLista(env))) return json({ liquidaciones: [], sin_migracion: true });
    if (ruta === '/liquidaciones' && metodo === 'GET') {
      return json({ liquidaciones: await liq.deGuardia(env, trabajador.id) });
    }
    const mLq = ruta.match(/^\/liquidaciones\/(\d+)\/(archivo|recibir)$/);
    if (mLq && mLq[2] === 'archivo' && metodo === 'GET') {
      const f = await liq.fila(env, Number(mLq[1]));
      if (!f || f.trabajador_id !== trabajador.id) return error('Esa liquidación no existe', 404);
      await liq.marcarVista(env, f);
      return responderPdfDocumento(env, { archivo_ruta: f.archivo_ruta, archivo_tipo: 'application/pdf',
        archivo_nombre: `Liquidacion ${liq.nombreMes(f.periodo)}.pdf` });
    }
    if (mLq && mLq[2] === 'recibir' && metodo === 'POST') {
      const r = await liq.recibir(env, request, trabajador, Number(mLq[1]), cuerpo);
      if (r.error) return error(r.error, r.status);
      return json(r, 201);
    }
    return error('Ruta no encontrada', 404);
  }

  const mFirma = ruta.match(/^\/documentos\/(\d+)$/);
  if (mFirma && metodo === 'GET') {
    if (!(await docs.tablasListas(env))) return error(docs.avisoMigracion(), 503);
    const d = await docs.ver(env, Number(mFirma[1]));
    if (!d || d.trabajador_id !== trabajador.id) {
      return error('Ese documento no existe', 404);
    }
    // Se manda el cuerpo entero: lo que se firma es lo que se lee, y un
    // resumen o un enlace a «ver más» sería firmar lo que no se leyó. Cuando
    // el documento llegó como archivo no hay cuerpo que mandar: la pantalla
    // pide el PDF por la ruta de abajo y lo dibuja hoja por hoja, que es la
    // misma idea.
    return json({
      documento: {
        id: d.id, numero: d.numero, titulo: d.titulo, cuerpo: d.cuerpo,
        estado: d.estado, por_confirmar: d.por_confirmar,
        creado_en: d.creado_en,
        tiene_archivo: d.tiene_archivo === true,
        archivo_nombre: d.archivo_nombre || null,
        archivo_paginas: d.archivo_paginas || null,
        tipo_nombre: d.datos?.tipo_nombre || null,
        base_legal: d.datos?.base_legal || null,
        firma_todas_hojas: d.firma_todas_hojas === true,
        firmas: d.firmas.map((f) => ({ rol: f.rol, nombre: f.nombre, firmado_en: f.firmado_en })),
        // Si ya firmó, la pantalla no le vuelve a pedir la firma: el documento
        // sigue `por_firmar` solo porque falta la de la empresa.
        ya_firmo: d.firmas.some((f) => f.rol === 'trabajador'),
      },
    });
  }

  // El PDF del documento, para leerlo antes de firmarlo. Solo el suyo: la
  // sesión del libro ya dice quién es, y esto es para que un id cambiado a
  // mano en la llamada no sirva para leer el papel de otro.
  const mPdf = ruta.match(/^\/documentos\/(\d+)\/archivo$/);
  if (mPdf && metodo === 'GET') {
    if (!(await docs.tablasListas(env))) return error(docs.avisoMigracion(), 503);
    const fila = await primero(env, 'documentos_generados'
      + '?select=trabajador_id,archivo_ruta,archivo_tipo,archivo_nombre'
      + `&id=eq.${Number(mPdf[1])}`);
    if (!fila || fila.trabajador_id !== trabajador.id) {
      return error('Ese documento no existe', 404);
    }
    return responderPdfDocumento(env, fila);
  }

  const mPoner = ruta.match(/^\/documentos\/(\d+)\/firma$/);
  if (mPoner && metodo === 'POST') {
    if (!(await docs.tablasListas(env))) return error(docs.avisoMigracion(), 503);
    const r = await docs.firmar(env, request, Number(mPoner[1]), {
      rol: 'trabajador', origen: 'asistencia',
      quien: trabajador.usuario, trabajador,
    }, cuerpo);
    if (r.error) return error(r.error, r.status);
    return json(r, 201);
  }

  return error('Ruta no encontrada', 404);
}

/**
 * Dice qué tablas responden. No devuelve ningún dato: solo si cada una existe
 * y es accesible, para saber si falta correr una migración.
 */
/**
 * Qué relaciones y qué columnas expone PostgREST, **en una sola pedida**.
 *
 * La raíz de la API devuelve su especificación OpenAPI: ahí está todo lo que
 * el Worker podría consultar, con sus columnas. Si una vista existe en la base
 * pero PostgREST no la ve, acá no sale, que es exactamente lo que importa
 * saber.
 */
async function esquemaExpuesto(env) {
  const spec = await buscar(env, '');
  const defs = spec?.definitions || {};
  const mapa = new Map();
  for (const [nombre, def] of Object.entries(defs)) {
    mapa.set(nombre, new Set(Object.keys(def?.properties || {})));
  }
  if (!mapa.size) throw new ErrorDatos('La raíz de PostgREST no devolvió el esquema', 502);
  return mapa;
}

// Lo que el diagnóstico revisa: primero las relaciones, después las columnas
// que llegaron en una migración posterior y que son la señal de que esa
// migración entró.
const RELACIONES = [
  'usuarios', 'clientes', 'instalaciones', 'servicios', 'tarifas',
  'ciclos', 'extras', 'bitacora', 'cotizaciones', 'cotizacion_items',
  'contactos', 'trabajadores', 'marcas',
  'contratos', 'documentos_trabajador', 'ausencias',
  'tipos_documento', 'parametros_rrhh', 'afps', 'tramos_impuesto',
  'plantillas_documento', 'bloques_plantilla', 'documentos_generados',
  'firmas_documento', 'datos_empresa', 'cargas_familiares',
  'articulos', 'entregas', 'v_entregas',
  'remuneraciones_mes', 'estados_pago', 'estado_pago_archivos',
  'bancos', 'roles_permisos', 'v_cuentas',
  'fichas_ingreso', 'intentos_publicos', 'tareas', 'tareas_comentarios',
  'v_personal', 'v_documentos', 'v_documentos_generados', 'v_estados_pago',
  'v_envios_prevencion',
  'documentos_prevencion', 'v_documentos_prevencion',
  'documentos_guardados', 'v_documentos_guardados',
  'rotaciones', 'rotacion_puntos', 'rotacion_dias', 'v_rotacion_dias',
  'dependencias', 'v_dependencias',
  'avisos_documentos', 'envios_alertas',
];

const COLUMNAS = [
  // [rótulo, relación, columnas que tienen que estar]
  ['ciclos_con_cobranza',          'ciclos',                 ['pago_estado']],
  ['ciclo_mensual',                'servicios',              ['ciclo_tipo']],
  ['marcas_con_correccion',        'marcas',                 ['origen', 'registrada_por', 'motivo']],
  ['cotizaciones_en_uf',           'cotizaciones',           ['moneda', 'uf_valor']],
  ['trabajador_cambia_clave',      'trabajadores',           ['debe_cambiar_clave']],
  ['usuarios_con_permisos_extra',  'usuarios',               ['permisos_extra']],
  ['contacto_con_limite',          'contactos',              ['ip_huella']],
  ['ficha_rrhh',                   'trabajadores',           ['fecha_ingreso', 'afp', 'salud_sistema']],
  ['documentos_con_archivo',       'documentos_trabajador',  ['archivo_ruta']],
  ['documentos_con_pronexo',       'documentos_trabajador',  ['pronexo_subido_en', 'pronexo_por']],
  ['documentos_desde_archivo',     'documentos_generados',   ['archivo_ruta', 'envio_id', 'tipo_documento']],
  ['documentos_desde_biblioteca',  'documentos_generados',   ['guardado_id', 'firmas_posicion']],
  ['instalaciones_con_direccion',  'instalaciones',          ['direccion']],
  ['permiso_de_borrar',            'usuarios',               ['puede_borrar']],
  ['anexo_con_cambios',            'plantillas_documento',   ['cambia_contrato']],
  ['anexo_aplicado',               'documentos_generados',   ['aplicado_en', 'aplicado_por']],
];

/**
 * El estado de la base, visto desde el Worker.
 *
 * **Va por el esquema de PostgREST y no por una consulta a cada tabla.** Hasta
 * el 02-11-2026 preguntaba una por una: cincuenta y tres pedidas en una sola
 * invocación, y **un Worker tiene un tope de cincuenta**. Las que caían
 * después del tope fallaban siempre —daba igual lo que hubiera en la base— y
 * las últimas de la lista son las vistas, así que el diagnóstico las daba por
 * desaparecidas. Costó pegar un reparador que no tenía nada que reparar: las
 * tres vistas estaban enteras, con permiso y con su columna `id`.
 *
 * No se vio antes porque en las pruebas locales el Worker corre sobre Node,
 * donde ese tope no existe: ahí salían las cincuenta y tres y todo en verde.
 * El tope es de la plataforma, no del código, así que **la forma de no volver
 * a chocar no es subirlo sino no necesitarlo**: ahora son tres pedidas en
 * total, y agregar una tabla a la lista no cuesta ninguna.
 */
async function revisarTablas(env) {
  const r = {};
  let mapa;
  try {
    mapa = await esquemaExpuesto(env);
  } catch (e) {
    // Sin el esquema no se puede afirmar nada de nada, y decir `false` de
    // todo sería inventar una base vacía. Se dice que no se pudo leer.
    return { esquema_leido: false, por_que: e?.message || 'sin mensaje' };
  }
  r.esquema_leido = true;

  for (const t of RELACIONES) r[t] = mapa.has(t);
  for (const [rotulo, relacion, cols] of COLUMNAS) {
    r[rotulo] = mapa.has(relacion) && cols.every((c) => mapa.get(relacion).has(c));
  }

  // Estas dos no salen del esquema: una cuenta filas y la otra pregunta por
  // Storage, que es otro servicio. Son las únicas dos pedidas que quedan.
  //
  // No basta con que la columna `puede_borrar` exista: si el update no corrió,
  // nadie tiene el permiso y los botones quedan apagados para todos. Se
  // informa cuántas cuentas lo tienen, nunca cuáles: esta ruta es pública.
  if (r.permiso_de_borrar) {
    try {
      const con = await buscar(env,
        'usuarios?select=usuario&puede_borrar=is.true&activo=is.true');
      r.cuentas_que_pueden_borrar = con.length;
    } catch {
      r.cuentas_que_pueden_borrar = null;
    }
  }
  // El archivo de un documento necesita las dos cosas: las columnas en la
  // tabla y el bucket en Storage, que van en la misma migración pero por
  // caminos distintos. Si falta el bucket, subir falla y hay que mirar acá.
  r.bucket_documentos = await arch.bucketListo(env);
  return r;
}

// ---------------------------------------------------------------- entrada
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Nada se contesta en claro. Tiene que ser lo primero: si la página de
    // ingreso llega a entregarse por http, la contraseña ya viaja a la vista.
    const aHttps = redireccionHttps(request, url);
    if (aHttps) return aHttps;

    if (!url.pathname.startsWith('/api/')) {
      // Un Worker, tres páginas con dominio propio: adm.seggarridos.com el
      // panel de cobranza y operaciones, asistencia.seggarridos.com el libro
      // del guardia, y rrhh.seggarridos.com Personas. Comparten base de datos,
      // sesión y código, que es justamente lo que se quería evitar duplicar: la
      // ficha de un guardia es una fila, la misma con la que marca turno y la
      // misma de la que sale su contrato.
      //
      // El dominio se lee de la cabecera Host y no de url.hostname: en
      // `wrangler dev` la URL de la petición es siempre la de la dirección
      // local, así que mirar ahí hacía que el subdominio no se pudiera probar.
      // Por eso mismo cada página se sirve además en su ruta (/asistencia,
      // /rrhh), que es como se prueban todas en el mismo localhost.
      const host = (request.headers.get('host') || url.hostname).split(':')[0].toLowerCase();
      const sub = host.split('.')[0];
      const pidePagina = url.pathname === '/' || !url.pathname.slice(1).includes('.');

      // Qué página es, mirando la ruta y no solo el dominio: el libro también
      // se sirve en adm.seggarridos.com/asistencia, y si esto mirara el
      // dominio, por ese camino quedaría con geolocation=() y el guardia no
      // podría registrar dónde marcó.
      //
      // /ficha es la ficha de ingreso, la única página sin sesión. Se entrega
      // igual en todos los dominios: el enlace sale con el que esté usando la
      // oficina y no tiene por qué fallar si alguien lo arma con otro.
      const cual =
        url.pathname === '/ficha' ? 'ficha'
        : sub === 'asistencia' || url.pathname === '/asistencia' ? 'asistencia'
        : sub === 'rrhh' || url.pathname === '/rrhh' ? 'rrhh'
        : 'panel';
      const cabeceras = cabecerasSeguridad(cual);

      // En el dominio de una página que no es el panel, cualquier ruta que
      // pida una página entrega la suya. Se pide sin la extensión: el servidor
      // de archivos resuelve /rrhh -> rrhh.html, y pedirlo con .html lo hace
      // responder un 307 a la dirección sin extensión en vez de la página.
      const propia = { asistencia: '/asistencia', rrhh: '/rrhh' }[sub];
      if (propia && pidePagina && url.pathname !== propia && url.pathname !== '/ficha') {
        return conCabeceras(
          await env.ASSETS.fetch(new Request(new URL(propia, url), request)), cabeceras);
      }
      return conCabeceras(await env.ASSETS.fetch(request), cabeceras);
    }

    try {
      // Contacto desde la web pública. Es la única ruta sin sesión que
      // escribe, así que valida con cuidado y recorta todo lo que entra.
      if (url.pathname === '/api/contacto') {
        const origen = request.headers.get('origin') || '';
        const permitidos = ['https://seggarridos.com', 'https://www.seggarridos.com',
                            'https://globseg-web.contacto-globseg.workers.dev'];
        // En desarrollo el Worker corre en localhost; ahí se acepta cualquier
        // origen local para poder probar el circuito completo. En producción
        // el servidor es adm.seggarridos.com y esta rama nunca se cumple.
        const enLocal = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        const ok = permitidos.includes(origen) ||
                   (enLocal && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origen));
        const cors = {
          'access-control-allow-origin': ok ? origen : permitidos[0],
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        };
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ error: 'Método no permitido' }),
            { status: 405, headers: { ...cors, 'content-type': 'application/json' } });
        }

        // Antes de leer el cuerpo: si este remitente ya se pasó, no hay para
        // qué parsear nada. El CORS de más arriba solo ordena a los
        // navegadores; lo que frena a un script es esto.
        const huella = await huellaDe(ipDe(request), env);
        // Si la revisión falla —la base no contesta, la migración todavía no
        // corrió—, el envío pasa. Lo que se protege es no perder un cliente:
        // negar un contacto bueno por eso sería causar el daño que el límite
        // existe para evitar.
        const limite = await revisarLimite(env, huella)
          .catch(e => { console.error('limite contacto:', e.message); return { ok: true }; });
        if (!limite.ok) {
          return new Response(JSON.stringify({ error: MENSAJES_LIMITE[limite.motivo] }), {
            status: 429,
            headers: { ...cors, 'content-type': 'application/json',
                       'retry-after': String(limite.segundos) },
          });
        }

        const d = await request.json().catch(() => ({}));
        const texto = (v, max) => {
          const t = typeof v === 'string' ? v.trim() : '';
          return t ? t.slice(0, max) : null;
        };
        const nombre = texto(d.Nombre ?? d.nombre, 120);
        const telefono = texto(d['Teléfono'] ?? d.telefono ?? d.fono, 40);
        if (!nombre) {
          return new Response(JSON.stringify({ error: 'Falta el nombre' }),
            { status: 400, headers: { ...cors, 'content-type': 'application/json' } });
        }
        if (!telefono && !texto(d.Correo ?? d.email, 120)) {
          return new Response(JSON.stringify({ error: 'Falta un teléfono o un correo' }),
            { status: 400, headers: { ...cors, 'content-type': 'application/json' } });
        }

        const contacto = {
          nombre,
          telefono,
          email: texto(d.Correo ?? d.email, 120),
          empresa: texto(d.Empresa ?? d.empresa, 160),
          comuna: texto(d.Comuna ?? d.comuna, 120),
          que_cuidar: texto(d['Qué hay que cuidar'] ?? d.lugar, 160),
          servicio: texto(d.Servicio ?? d.servicio, 120),
          turno: texto(d.Turno ?? d.turno, 60),
          detalle: texto(d.Detalle ?? d.detalle, 2000),
          origen: texto(d.Origen ?? d.origen, 120),
        };

        try {
          try {
            await insertar(env, 'contactos', { ...contacto, ip_huella: huella });
          } catch (e) {
            // La huella es para contar, no es parte del contacto. Si la
            // migración todavía no corrió en la base —ya pasó una vez con las
            // tablas de asistencia—, el contacto entra igual sin ella.
            if (!/ip_huella/.test(e.message || '')) throw e;
            console.error('contacto: falta la columna ip_huella, entra sin límite');
            await insertar(env, 'contactos', contacto);
          }
          // Después del bueno, no del rechazado: así la limpieza queda acotada
          // por el propio límite y un script no puede provocarla en serie.
          await limpiarHuellas(env)
            .catch(e => console.error('limpiar huellas:', e.message));
        } catch (e) {
          console.error('contacto:', e.message);
          return new Response(JSON.stringify({ error: 'No se pudo guardar. Intente de nuevo.' }),
            { status: 502, headers: { ...cors, 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }),
          { status: 201, headers: { ...cors, 'content-type': 'application/json' } });
      }

      // La ficha de ingreso. Es la segunda ruta sin sesión que escribe —la
      // otra es el contacto de la web— y la única que toca la tabla de
      // personas, así que lleva lo mismo: tope por IP, validación estricta de
      // todo lo que llega, y un token inválido, vencido o ya usado que
      // contesta siempre lo mismo.
      //
      // No lleva CORS a propósito: la página que la usa la sirve este mismo
      // Worker, así que no hay nada legítimo llamándola desde otro origen.
      if (url.pathname.startsWith('/api/ficha/')) {
        if (request.method !== 'POST') return error('Método no permitido', 405);

        const huella = await huellaDe(ipDe(request), env);
        // Si la revisión del tope falla —la migración no corrió, la base no
        // contesta—, el intento pasa. Lo que protege esa puerta es el token,
        // que no se adivina; dejar afuera a quien empieza el lunes porque la
        // consulta del contador falló sería el daño que el tope evita.
        const limite = await revisarLimitePuerta(env, 'ficha', huella)
          .catch(e => { console.error('limite ficha:', e.message); return { ok: true }; });
        if (!limite.ok) {
          return new Response(JSON.stringify({ error: MENSAJES_PUERTA[limite.motivo] }), {
            status: 429,
            headers: { 'content-type': 'application/json; charset=utf-8',
                       'retry-after': String(limite.segundos),
                       'cache-control': 'no-store', ...soloHttps() },
          });
        }
        await anotarIntento(env, 'ficha', huella)
          .catch(e => console.error('anotar intento ficha:', e.message));

        // La foto de un papel llega como bytes, no como JSON: el token y cuál
        // papel es vienen en cabeceras. El tamaño se mira antes de leer nada.
        if (url.pathname === '/api/ficha/archivo') {
          const declarado = Number(request.headers.get('content-length') || 0);
          if (declarado > arch.MAX_BYTES) {
            return error('El archivo pesa demasiado. Saque la foto de nuevo o mande un PDF más liviano.', 413);
          }
          const bytes = new Uint8Array(await request.arrayBuffer());
          let nombre = '';
          try { nombre = decodeURIComponent(request.headers.get('x-archivo-nombre') || ''); } catch (_) {}
          const r = await ing.subirArchivo(env, request.headers.get('x-ficha-token') || '',
            request.headers.get('x-ficha-papel') || '', bytes, nombre);
          if (r.error) return error(r.error, r.status);
          return json(r, 201);
        }

        const d = await request.json().catch(() => ({}));
        const token = typeof d.token === 'string' ? d.token : '';

        if (url.pathname === '/api/ficha/abrir') {
          const r = await ing.abrir(env, token);
          if (r.error) return error(r.error, r.status);
          return json(r);
        }
        if (url.pathname === '/api/ficha/enviar') {
          const r = await ing.recibir(env, token, d, huella);
          if (r.error) {
            return r.campo ? json({ error: r.error, campo: r.campo }, r.status) : error(r.error, r.status);
          }
          // Después de una buena, nunca después de una rechazada: así la
          // limpieza queda acotada por el propio tope.
          await limpiarIntentos(env).catch(e => console.error('limpiar intentos:', e.message));
          return json(r);
        }
        return error('Ruta no encontrada', 404);
      }

      // Revisa la configuración sin mostrar ningún valor: solo responde
      // sí o no sobre la forma de las claves. Sirve para no adivinar cuando
      // la conexión falla.
      if (url.pathname === '/api/diagnostico') {
        const k = (env.SUPABASE_SERVICE_KEY || '').trim();
        return json({
          url_configurada: !!env.SUPABASE_URL,
          clave_presente: k.length > 0,
          clave_es_la_secreta_nueva: k.startsWith('sb_secret_'),
          clave_es_la_antigua_jwt: k.startsWith('ey') && k.split('.').length === 3,
          clave_es_la_publica: k.startsWith('sb_publishable_'),
          clave_tiene_caracteres_raros: /[^\x21-\x7E]/.test(k),
          clave_parece_recortada: k.length > 0 && k.length < 30,
          secreto_de_sesion_configurado: !!env.SESION_SECRETO,
          correo_de_alertas_configurado: !!env.RESEND_API_KEY,
          tablas: await revisarTablas(env),
        });
      }

      // Ingreso y salida: son las únicas rutas sin sesión previa.
      if (url.pathname === '/api/sesion') {
        if (request.method === 'POST') {
          const datos = await request.json().catch(() => ({}));
          const r = await ingresar(env, datos.usuario, datos.clave);
          if (r.error) return error(r.error, r.status);
          const cookie = await crearSesion(r.usuario, env);
          const seguro = url.protocol === 'https:';
          await anotar(env, r.usuario.usuario, 'usuario', null, 'ingresó', null);
          return new Response(JSON.stringify({
            ok: true,
            usuario: { usuario: r.usuario.usuario, nombre: r.usuario.nombre,
                       rol: r.usuario.rol, debe_cambiar_clave: r.usuario.debe_cambiar_clave },
          }), {
            headers: { 'content-type': 'application/json; charset=utf-8',
                       'set-cookie': cookieSesion(cookie, 60 * 60 * 10, seguro),
                       'cache-control': 'no-store', ...soloHttps() },
          });
        }
        if (request.method === 'DELETE') {
          return new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json; charset=utf-8',
                       'set-cookie': cookieBorrada(url.protocol === 'https:'),
                       'cache-control': 'no-store', ...soloHttps() },
          });
        }
      }

      if (url.pathname.startsWith('/api/asistencia/')) {
        return await apiAsistencia(request, env, url);
      }

      const usuario = await identificar(request, env);
      if (!usuario) return error('Sin sesión', 401);
      return await api(request, env, url, usuario);
    } catch (e) {
      // Las del Sistema Contable traen su mensaje listo: no son de la base.
      if (e instanceof contab.ErrorContable) {
        console.error('Sistema Contable:', e.status, e.message);
        return error(e.message, e.status || 502);
      }
      if (e instanceof ErrorDatos) {
        console.error('Supabase:', e.status, e.message, JSON.stringify(e.detalle));
        // 42501 es "permission denied" de Postgres. Como al rol público se le
        // quitó todo acceso a propósito, verlo acá significa casi siempre que
        // SUPABASE_SERVICE_KEY tiene la clave publishable en vez de la secreta.
        if (e.detalle?.code === '42501') {
          return error(
            'La clave de Supabase configurada no tiene permisos: parece ser la ' +
            'publishable en vez de la secreta. Revise SUPABASE_SERVICE_KEY.', 500);
        }
        return error('La base de datos rechazó la operación: ' + e.message, 502);
      }
      // Los de Storage ya vienen con el mensaje escrito para quien lo lee en
      // pantalla: dice qué se estaba haciendo y qué revisar.
      if (e instanceof arch.ErrorArchivo) {
        console.error('Storage:', e.status, e.message);
        return error(e.message, e.status || 502);
      }
      console.error(e);
      return error('Error inesperado: ' + e.message, 500);
    }
  },

  // El aviso diario de documentación pendiente (17-11-2026). Corre a las 11:00
  // UTC, que son las 8 de la mañana en Chile en horario de verano y las 7 en
  // invierno. Manda solo si hay algo nuevo, y deja anotado en envios_alertas
  // lo que hizo, también cuando falla: un aviso que falla en silencio todos
  // los días es peor que no tener aviso.
  async scheduled(evento, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        const r = await alertas.enviarResumen(env, { origen: 'diario' });
        console.log('alertas:', JSON.stringify(r).slice(0, 300));
      } catch (e) {
        console.error('alertas:', e.message);
      }
      // Recordatorio de subir las liquidaciones del mes anterior (23-12-2026).
      try {
        console.log('liquidaciones:', JSON.stringify(await liq.recordar(env)));
      } catch (e) {
        console.error('liquidaciones:', e.message);
      }
    })());
  },
};
