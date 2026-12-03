-- =============================================================================
-- Órdenes de compra (adm.seggarridos.com → Compras → Órdenes de compra)
--
-- Dos listas en el mismo apartado:
--   · Emitidas: las que GLOBSEG le hace a un proveedor. Nacen «por aprobar» y
--     solo José o Joaquín las aprueban o rechazan (OC_APRUEBAN en
--     wrangler.jsonc). Una rechazada se corrige y vuelve a quedar por aprobar.
--   · Recibidas: las que manda un cliente para poder facturarle el servicio.
--     No pasan por aprobación: ya vienen aprobadas por el cliente.
--
-- A cada una se le adjunta su PDF y se le anotan las facturas que la cubren.
-- Una OC puede tener varias facturas (las de los clientes suelen cubrir varios
-- meses), así que lo que falta por facturar es el total menos lo facturado, y
-- la base no deja facturar más que el total.
--
-- La abren cuatro cuentas (Joaquín, José, Sebastián y vislaj) con un permiso
-- nuevo, `compras`, que se reparte desde Sistema → Usuarios como los demás.
--
-- Solo AGREGA: dos tablas, el permiso en las dos listas que la base acepta, y
-- ese permiso a esas cuatro cuentas. No borra nada. Se puede correr dos veces.
-- =============================================================================

-- 1. Las órdenes ----------------------------------------------------------------
create table if not exists ordenes_compra (
  id               bigint generated always as identity primary key,
  tipo             text not null check (tipo in ('emitida', 'recibida')),
  numero           text not null,
  fecha            date not null,
  -- Proveedor (emitida) o cliente (recibida). El cliente puede quedar ligado
  -- a la tabla de clientes; el proveedor no tiene tabla y va escrito.
  contraparte      text not null,
  contraparte_rut  text,
  cliente_id       bigint references clientes(id) on delete set null,
  instalacion_id   bigint references instalaciones(id) on delete set null,
  detalle          text,
  monto_neto       bigint not null check (monto_neto >= 0),
  monto_total      bigint not null check (monto_total >= monto_neto),
  estado           text not null check (estado in
                     ('por_aprobar', 'aprobada', 'rechazada', 'vigente', 'anulada')),
  aprobado_por     text,
  aprobado_en      timestamptz,
  motivo           text,          -- de un rechazo o una anulación
  observacion      text,
  archivo_ruta     text,
  archivo_nombre   text,
  archivo_tipo     text,
  archivo_bytes    bigint,
  creado_por       text,
  creado_en        timestamptz not null default now(),
  actualizado_en   timestamptz not null default now(),

  -- El estado tiene que ser de su lista: una recibida no se «aprueba».
  constraint oc_estado_segun_tipo check (
    (tipo = 'emitida'  and estado in ('por_aprobar', 'aprobada', 'rechazada', 'anulada')) or
    (tipo = 'recibida' and estado in ('vigente', 'anulada'))),
  -- Un mismo número no se repite: entre las emitidas, nunca; entre las
  -- recibidas, no para el mismo cliente.
  constraint oc_numero_unico unique (tipo, contraparte, numero)
);

create index if not exists idx_oc_tipo_estado on ordenes_compra(tipo, estado);
create index if not exists idx_oc_fecha on ordenes_compra(fecha desc);

comment on table ordenes_compra is
  'Órdenes de compra: emitidas a proveedores (con aprobación de gerencia) y recibidas de clientes (para facturar).';

alter table ordenes_compra enable row level security;

-- 2. Las facturas de cada orden ------------------------------------------------
create table if not exists oc_facturas (
  id          bigint generated always as identity primary key,
  oc_id       bigint not null references ordenes_compra(id) on delete cascade,
  numero      text not null,
  fecha       date not null,
  monto       bigint not null check (monto > 0),
  pagada_en   date,
  creado_por  text,
  creado_en   timestamptz not null default now(),
  constraint oc_factura_una_vez unique (oc_id, numero)
);

create index if not exists idx_oc_facturas_oc on oc_facturas(oc_id);

alter table oc_facturas enable row level security;

-- No se factura más que el total de la orden. Lo revisa la base y no solo la
-- pantalla: dos personas anotando a la vez no pueden pasarse.
create or replace function oc_facturas_no_pasar_total() returns trigger
language plpgsql as $$
declare
  total bigint;
  suma  bigint;
begin
  select monto_total into total from ordenes_compra where id = new.oc_id for update;
  select coalesce(sum(monto), 0) into suma from oc_facturas
   where oc_id = new.oc_id and id is distinct from new.id;
  if suma + new.monto > total then
    raise exception 'Con esa factura se pasaría del total de la orden (% de %)', suma + new.monto, total
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists oc_facturas_total on oc_facturas;
create trigger oc_facturas_total before insert or update of monto, oc_id on oc_facturas
  for each row execute function oc_facturas_no_pasar_total();

-- 3. El permiso `compras` -------------------------------------------------------
alter table usuarios drop constraint if exists usuarios_permisos_extra_validos;
alter table usuarios add constraint usuarios_permisos_extra_validos
  check (permisos_extra <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                                 'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras']);

alter table roles_permisos drop constraint if exists roles_permisos_modulos_validos;
alter table roles_permisos add constraint roles_permisos_modulos_validos
  check (permisos <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                           'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras']);

-- 4. A quién se le da -----------------------------------------------------------
-- Como permiso de cada cuenta y no del rol, igual que la planilla: vislaj es
-- practicante, y otra cuenta de gerencia que se cree después no lo recibe sin
-- que alguien lo marque.
update usuarios
   set permisos_extra = array(select distinct unnest(coalesce(permisos_extra, '{}') || array['compras']))
 where usuario in ('jgarridob', 'jgarridoh', 'sgarridob', 'vislaj');
