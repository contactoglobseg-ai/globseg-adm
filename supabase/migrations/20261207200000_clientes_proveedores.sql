-- =============================================================================
-- Clientes y proveedores (adm.seggarridos.com → Registros)
--
-- Lo pidió Sebastián el 07-12-2026: una hoja de clientes y otra de
-- proveedores, con una lista inicial exportada del sistema contable, y desde
-- ahí en adelante el cliente o el proveedor se crea en el panel.
--
-- · `clientes` ya existía (la usan servicios, instalaciones y órdenes de
--   compra). Se le agregan las columnas que faltaban: giro, teléfono, la
--   condición de pago habitual y quién la creó o la tocó por última vez.
-- · `proveedores` es nueva. Hasta hoy el proveedor de una orden de compra iba
--   escrito a mano en `ordenes_compra.contraparte`; esta migración no cambia
--   eso, solo deja la tabla para elegirlo.
-- · El RUT no se repite: se compara sin puntos ni guión y con la K mayúscula,
--   igual que src/rut.js. Un RUT vacío no choca con nada.
-- · Permiso nuevo `maestros` («Clientes y proveedores»), que se reparte desde
--   Sistema → Usuarios. Se les da a las tres cuentas de gerencia.
--
-- Solo AGREGA. No borra ni cambia datos. Se puede correr dos veces.
-- =============================================================================

-- 1. Clientes: columnas nuevas --------------------------------------------------
alter table clientes add column if not exists giro            text;
alter table clientes add column if not exists telefono        text;
alter table clientes add column if not exists condicion_pago  text;
alter table clientes add column if not exists creado_por      text;
alter table clientes add column if not exists actualizado_en  timestamptz;
alter table clientes add column if not exists origen          text;   -- 'panel' | 'importado' | 'nota_venta'

create unique index if not exists clientes_rut_unico
  on clientes (upper(regexp_replace(rut, '[^0-9kK]', '', 'g')))
  where rut is not null and rut <> '';

-- 2. Proveedores ----------------------------------------------------------------
create table if not exists proveedores (
  id              bigint generated always as identity primary key,
  nombre          text not null,
  rut             text,
  giro            text,
  contacto        text,
  telefono        text,
  email           text,
  condicion_pago  text,
  activo          boolean not null default true,
  origen          text,
  creado_por      text,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz
);

create unique index if not exists proveedores_nombre_unico on proveedores (lower(nombre));
create unique index if not exists proveedores_rut_unico
  on proveedores (upper(regexp_replace(rut, '[^0-9kK]', '', 'g')))
  where rut is not null and rut <> '';

comment on table proveedores is
  'Proveedores de GLOBSEG. Se crean en el panel (Registros → Proveedores) o se importan del sistema contable.';

alter table proveedores enable row level security;

-- 3. El permiso `maestros` --------------------------------------------------------
alter table usuarios drop constraint if exists usuarios_permisos_extra_validos;
alter table usuarios add constraint usuarios_permisos_extra_validos
  check (permisos_extra <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                                 'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                                 'maestros']);

alter table roles_permisos drop constraint if exists roles_permisos_modulos_validos;
alter table roles_permisos add constraint roles_permisos_modulos_validos
  check (permisos <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                           'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                           'maestros']);

-- 4. A quién se le da -------------------------------------------------------------
-- A cada cuenta de gerencia y no al rol, como Compras: desde Sistema → Usuarios
-- se le puede dar a quien más haga falta.
update usuarios
   set permisos_extra = array(select distinct unnest(coalesce(permisos_extra, '{}') || array['maestros']))
 where usuario in ('jgarridob', 'jgarridoh', 'sgarridob');
