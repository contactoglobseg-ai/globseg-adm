-- =============================================================================
-- Contabilidad (adm.seggarridos.com/contabilidad)
--
-- Las cifras del módulo se leen del Sistema Contable y no se guardan acá. Lo
-- único que se guarda es lo que decide la oficina en el flujo de caja:
--
-- · clave 'flujo': qué cuenta de gasto es fija, variable o queda fuera del
--   flujo, y las provisiones escritas a mano (concepto, cuenta o tipo, monto,
--   mes y si se repite). Lo revisa src/contabilidad.js antes de guardarlo.
--
-- Una fila por clave, para no abrir una tabla por cada ajuste que se agregue.
-- Solo AGREGA una tabla. Se puede correr dos veces.
-- =============================================================================

create table if not exists contabilidad_config (
  clave            text primary key,
  valor            jsonb not null default '{}'::jsonb,
  actualizado_por  text,
  actualizado_en   timestamptz not null default now()
);

comment on table contabilidad_config is
  'Ajustes del módulo de contabilidad que decide la oficina (clasificación de gastos y provisiones del flujo de caja). Las cifras vienen del Sistema Contable.';

-- Cerrada como el resto: solo el Worker la abre, con la clave de servicio.
alter table contabilidad_config enable row level security;
