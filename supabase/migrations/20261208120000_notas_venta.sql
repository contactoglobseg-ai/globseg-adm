-- =============================================================================
-- Notas de venta (adm.seggarridos.com → Cobranza → Notas de venta)
--
-- Hasta ahora la nota de venta vivía solo en el navegador: el folio se podía
-- repetir entre dos computadores y la nota no aparecía en ningún lado. Desde
-- acá se guarda al emitirla:
--
-- · El folio lo pone el servidor, correlativo y único (NV-0001, NV-0002…).
-- · El cliente sale de la tabla `clientes`: se guarda su id y además su nombre
--   y RUT de ese momento, para que la nota diga lo mismo aunque después se
--   corrija el registro.
-- · Plan (sin fecha de término) o extraordinario (con inicio y término).
-- · Nace «por facturar» y «cobro pendiente». El calendario la muestra el día
--   que se emitió (por facturar) y el día que vence (por cobrar).
--
-- Solo AGREGA una tabla. Se puede correr dos veces.
-- =============================================================================

create table if not exists notas_venta (
  id                  bigint generated always as identity primary key,
  folio               integer not null unique check (folio > 0),
  numero              text generated always as ('NV-' || lpad(folio::text, 4, '0')) stored,
  emision             date not null,
  cliente_id          bigint not null references clientes(id),
  cliente_nombre      text not null,
  cliente_rut         text not null,
  tipo                text not null check (tipo in ('plan', 'extraordinario')),
  servicio            text not null,
  unidad              text,
  descripcion         text,
  desde               date not null,
  hasta               date,
  cantidad            numeric(12, 2) not null check (cantidad > 0),
  precio_unitario     bigint not null check (precio_unitario > 0),
  neto                bigint not null check (neto >= 0),
  iva                 bigint not null check (iva >= 0),
  total               bigint not null check (total = neto + iva),
  condicion_pago      text not null,
  vence               date not null,
  centro_costo        text not null,
  emitida_por         text not null,
  estado_facturacion  text not null default 'por_facturar'
                        check (estado_facturacion in ('por_facturar', 'facturada', 'anulada')),
  estado_cobro        text not null default 'pendiente'
                        check (estado_cobro in ('pendiente', 'cobrada')),
  factura_folio       text,
  creado_por          text not null,
  creado_en           timestamptz not null default now(),

  -- Un plan no tiene término; uno extraordinario sí, y no antes del inicio.
  constraint nv_fechas check (
    (tipo = 'plan' and hasta is null) or
    (tipo = 'extraordinario' and hasta is not null and hasta >= desde))
);

create index if not exists idx_nv_emision on notas_venta(emision);
create index if not exists idx_nv_vence on notas_venta(vence);
create index if not exists idx_nv_cliente on notas_venta(cliente_id);

comment on table notas_venta is
  'Notas de venta: documento interno que origina el movimiento contable; la factura electrónica se emite después desde la nota.';

alter table notas_venta enable row level security;
