-- Turnos extra de los guardias (30-12-2026, pedido de José Garrido).
--
-- José anotaba en papel los turnos extra que hace cada guardia y lo que se le
-- paga por cada uno. Ahora lo registra en adm → Operaciones → Turnos extra, y
-- a fin de mes saca el resumen por guardia y lo descarga en Excel para
-- sumarlo a la liquidación.
--
-- Solo registran y ven las cuentas de TURNOS_EXTRA_USUARIOS (wrangler.jsonc).
-- Se puede pegar dos veces sin romper nada.

create table if not exists turnos_extra (
  id              bigint generated always as identity primary key,
  -- RESTRICT y no CASCADE: lo pagado no puede desaparecer porque se borró
  -- una ficha. En la práctica los trabajadores se desactivan, no se borran.
  trabajador_id   bigint not null references trabajadores(id) on delete restrict,
  instalacion_id  bigint not null references instalaciones(id) on delete restrict,
  fecha           date   not null,
  monto           integer not null check (monto > 0 and monto <= 2000000),
  registrado_por  text   not null,
  creado_en       timestamptz not null default now()
);
create index if not exists turnos_extra_fecha on turnos_extra (fecha);
create index if not exists turnos_extra_trabajador on turnos_extra (trabajador_id, fecha);

-- Solo el Worker, con la clave de servicio, lee y escribe.
alter table turnos_extra enable row level security;
