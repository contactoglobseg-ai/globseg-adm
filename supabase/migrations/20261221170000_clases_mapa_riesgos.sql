-- Mapa de riesgos y Difusión Mapa de riesgos en la carpeta de la empresa
-- (21-12-2026). Son clases nuevas de la lista de Prevención: se pueden
-- guardar en la carpeta y mandar a la firma de José Garrido.
alter table documentos_prevencion drop constraint if exists docprev_clase_valida;
alter table documentos_prevencion add constraint docprev_clase_valida check (clase = any (array[
  'miper', 'mapa_riesgos', 'difusion_mapa_riesgos', 'programa', 'riohs', 'comite_paritario',
  'plan_emergencia', 'mutual', 'investigacion', 'charla', 'procedimiento', 'otro']));
