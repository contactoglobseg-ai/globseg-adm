-- Vacaciones que pide el guardia desde asistencia y aprueba la gerencia.
--
-- No hay tabla nueva: una solicitud es una fila de `ausencias` de tipo
-- `feriado` con estado `solicitada` (ese estado ya existía). Lo que falta es
-- saber de dónde vino y qué se contestó:
--
--   origen           'panel' si la cargó RRHH, 'asistencia' si la pidió el guardia.
--   resuelta_en      cuándo se aprobó, rechazó o retiró.
--   nota_resolucion  lo que la gerencia le contesta al guardia (obligatorio al
--                    rechazar). `motivo` sigue siendo lo que escribió quien pidió.
--
-- Se puede pegar dos veces sin romper nada.

alter table ausencias add column if not exists origen text not null default 'panel';
alter table ausencias add column if not exists resuelta_en timestamptz;
alter table ausencias add column if not exists nota_resolucion text;

do $$ begin
  alter table ausencias add constraint ausencia_origen_valido
    check (origen in ('panel', 'asistencia'));
exception when duplicate_object then null; end $$;

-- Lo pendiente se busca siempre por estado y tipo.
create index if not exists ausencias_pendientes
  on ausencias (estado, tipo) where estado = 'solicitada';
