-- Liquidaciones de sueldo del ERP, repartidas a cada guardia (23-12-2026).
--
-- No se calculan acá: el PDF lo imprime el Sistema Contable, RRHH lo sube en
-- Personas → Liquidaciones, la pantalla lo separa por RUT y cada guardia ve la
-- suya en asistencia → «Mis liquidaciones», donde firma que la recibió.
--
-- Una por persona y por mes: volver a subir el mes reemplaza la anterior.
-- El archivo vive en el bucket privado documentos-rrhh, carpeta liquidaciones/.
-- Se puede pegar dos veces sin romper nada.

create table if not exists liquidaciones (
  id              bigint generated always as identity primary key,
  trabajador_id   bigint not null references trabajadores(id) on delete cascade,
  periodo         date   not null check (extract(day from periodo) = 1),
  archivo_ruta    text   not null,
  archivo_bytes   integer,
  paginas         integer,
  liquido         bigint,                -- «Líquido a pagar», leído del PDF; solo para el resumen
  subido_por      text,
  subido_en       timestamptz not null default now(),
  visto_en        timestamptz,           -- la primera vez que el guardia la abrió
  recibido_en     timestamptz,           -- firmó «Declaro haber revisado y recibido…»
  recibido_firma  text,
  recibido_huella text,
  recibido_agente text,
  unique (trabajador_id, periodo)
);
create index if not exists liquidaciones_periodo on liquidaciones (periodo);

-- Solo el Worker, con la clave de servicio, lee y escribe: sin políticas para
-- anon ni authenticated.
alter table liquidaciones enable row level security;
