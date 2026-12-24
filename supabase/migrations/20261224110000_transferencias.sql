-- =============================================================================
-- Pagos y transferencias (adm.seggarridos.com → Contabilidad → Pagos y transferencias)
--
-- Lo pidió Sebastián el 24-12-2026: se pagaban cosas que el contador no sabía
-- qué eran. Desde ahora lo que hay que pagar vive en una sola lista:
--   · Solo las cuentas de PAGOS_SUBEN (wrangler.jsonc: sgarridob) suben un
--     pago, aceptan una solicitud, lo marcan pagado o lo anulan.
--   · El resto SOLICITA. Una solicitud no entra a la lista de pagos hasta que
--     el contador la acepta; si la rechaza, dice por qué.
--   · Sin respaldo se puede subir, con motivo, y queda en rojo con 5 días
--     hábiles para entregar el documento.
--
-- Solo AGREGA: una tabla, el permiso `transferencias` en las dos listas que la
-- base acepta, y ese permiso a tres cuentas. Se puede correr dos veces.
-- =============================================================================

create table if not exists transferencias (
  id                bigint generated always as identity primary key,
  tipo              text not null,
  beneficiario      text not null check (length(btrim(beneficiario)) > 0),
  rut               text,
  banco             text,
  tipo_cuenta       text,
  numero_cuenta     text,
  monto             bigint not null check (monto > 0),
  motivo            text not null check (length(btrim(motivo)) > 0),
  documento         text,          -- N° de factura, boleta o liquidación
  fecha_limite      date,
  urgente           boolean not null default false,

  estado            text not null check (estado in
                      ('solicitado', 'por_pagar', 'pagado', 'rechazado', 'anulado')),
  solicitado_por    text not null,
  autorizado_por    text,
  autorizado_en     timestamptz,
  nota_estado       text,          -- motivo de un rechazo o una anulación
  aviso_duplicado   text,          -- a qué otro pago se parecía al guardarlo

  pagado_en         date,
  pagado_por        text,
  numero_operacion  text,

  motivo_sin_respaldo text,
  respaldo_vence    date,
  respaldo_ruta     text,
  respaldo_nombre   text,
  respaldo_tipo     text,
  comprobante_ruta   text,
  comprobante_nombre text,
  comprobante_tipo   text,

  creado_en         timestamptz not null default now(),
  actualizado_en    timestamptz not null default now(),

  -- Nada queda por pagar ni pagado sin que conste quién lo autorizó. Lo
  -- revisa la base y no solo la pantalla.
  constraint transf_autorizada check (
    estado not in ('por_pagar', 'pagado') or (autorizado_por is not null and autorizado_en is not null)),
  constraint transf_pagada check (
    (estado = 'pagado') = (pagado_en is not null))
);

create index if not exists idx_transf_estado on transferencias(estado, fecha_limite);
create index if not exists idx_transf_solicita on transferencias(solicitado_por, creado_en desc);

comment on table transferencias is
  'Pagos y transferencias por hacer. Los sube y autoriza solo el contador (PAGOS_SUBEN); el resto solicita.';

-- RLS activo y sin políticas, como todo lo demás: entra solo el Worker.
alter table transferencias enable row level security;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on transferencias from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on transferencias to service_role;
  end if;
end $$;

-- El permiso `transferencias` ---------------------------------------------------
alter table usuarios drop constraint if exists usuarios_permisos_extra_validos;
alter table usuarios add constraint usuarios_permisos_extra_validos
  check (permisos_extra <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                                 'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                                 'maestros', 'transferencias']);

alter table roles_permisos drop constraint if exists roles_permisos_modulos_validos;
alter table roles_permisos add constraint roles_permisos_modulos_validos
  check (permisos <@ array['facturacion', 'cotizaciones', 'personal', 'documentos',
                           'rrhh', 'remuneraciones', 'usuarios', 'planilla', 'compras',
                           'maestros', 'transferencias']);

-- Abrir la pantalla no es poder subir pagos: José y Joaquín entran a solicitar.
update usuarios
   set permisos_extra = array(select distinct unnest(coalesce(permisos_extra, '{}') || array['transferencias']))
 where usuario in ('sgarridob', 'jgarridoh', 'jgarridob');

select 'pagos y transferencias listo' as resultado,
       (select count(*) from usuarios where 'transferencias' = any(permisos_extra)) as cuentas_con_acceso;
