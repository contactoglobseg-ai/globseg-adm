-- =============================================================================
-- Combustible (adm.seggarridos.com → Flota → Combustible)
--
-- Lo pidió Sebastián el 08-12-2026: el gasto en combustible de las camionetas,
-- con gráficos por camioneta, por chofer y por mes, en pesos y con la
-- variación contra el año anterior.
--
-- · Las cargas vienen de la tarjeta Copec Empresa. Copec no tiene una API
--   pública, así que entran importando el informe de transacciones que se
--   descarga del portal (Excel o CSV), o a mano. Cuando Copec entregue una
--   integración, entra por la misma tabla con origen 'copec_api'.
-- · Una carga no se repite: si el informe trae número de transacción se usa
--   ese; si no, se arma una huella con patente, fecha y hora, litros y monto.
--   Así se puede importar el mismo mes dos veces sin duplicar.
-- · `vehiculos` guarda cada camioneta con su chofer habitual. Cuando una carga
--   no dice quién manejaba, se le atribuye al chofer habitual de la patente.
-- · Permiso nuevo `flota` («Flota y combustible»), que se reparte desde
--   Sistema → Usuarios. Se les da a las tres cuentas de gerencia.
--
-- Solo AGREGA. No borra ni cambia datos. Se puede correr dos veces.
-- =============================================================================

-- 1. Vehículos ----------------------------------------------------------------
create table if not exists vehiculos (
  id              bigint generated always as identity primary key,
  patente         text not null,                 -- sin guiones ni espacios, en mayúsculas
  descripcion     text,                          -- «Hilux blanca», «Mitsubishi L200»…
  chofer          text,                          -- chofer habitual
  activo          boolean not null default true,
  creado_por      text,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz
);
create unique index if not exists vehiculos_patente_unica on vehiculos (patente);
alter table vehiculos enable row level security;

-- 2. Cargas de combustible -----------------------------------------------------
create table if not exists combustible_cargas (
  id              bigint generated always as identity primary key,
  fecha           timestamptz not null,
  patente         text,                          -- normalizada, como en vehiculos
  chofer          text,                          -- como viene en el informe o a mano
  litros          numeric(10,2),
  monto           integer not null,              -- pesos, IVA incluido
  precio_litro    numeric(10,2),
  producto        text,                          -- Diésel, Gasolina 93…
  estacion        text,
  odometro        integer,
  tarjeta         text,                          -- últimos dígitos, nunca el número completo
  documento       text,                          -- n° de transacción o guía de Copec
  huella          text not null,                 -- para no repetir la misma carga
  origen          text not null default 'importado',  -- 'importado' | 'panel' | 'copec_api'
  creado_por      text,
  creado_en       timestamptz not null default now()
);
create unique index if not exists combustible_cargas_huella on combustible_cargas (huella);
create index if not exists combustible_cargas_fecha on combustible_cargas (fecha);
create index if not exists combustible_cargas_patente on combustible_cargas (patente);

comment on table combustible_cargas is
  'Cargas de combustible de la flota (tarjeta Copec Empresa). Se importan del informe del portal o se registran en el panel.';

alter table combustible_cargas enable row level security;

-- 3. El permiso `flota` ----------------------------------------------------------
alter table usuarios drop constraint if exists usuarios_permisos_extra_validos;
alter table usuarios add constraint usuarios_permisos_extra_validos
  check (permisos_extra <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                                 'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                                 'maestros', 'flota']);

alter table roles_permisos drop constraint if exists roles_permisos_modulos_validos;
alter table roles_permisos add constraint roles_permisos_modulos_validos
  check (permisos <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                           'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                           'maestros', 'flota']);

-- 4. A quién se le da -------------------------------------------------------------
update usuarios
   set permisos_extra = array(select distinct unnest(coalesce(permisos_extra, '{}') || array['flota']))
 where usuario in ('jgarridob', 'jgarridoh', 'sgarridob');
