-- La firma de la empresa en los documentos de prevención.
--
-- La pidió la gerencia el 18-12-2026: la difusión del mapa de riesgos, la
-- matriz IPER y el plan de emergencia llevan también la firma de José
-- Garrido, el representante legal. La prevencionista marca «Pedir también la
-- firma de la empresa» al mandar, y a José le aparece en el Inicio del panel,
-- en «Documentos por firmar» (src/firmaempresa.js).
--
-- Dos piezas:
--
-- 1. Cuatro plantillas iguales a `prevencion_archivo` que solo cambian en
--    quiénes firman. Es el mismo camino que ya usan contrato y anexo
--    (`archivo_con_empresa`) y la prevencionista (`prevencion_archivo_relator`):
--    el estado «firmado» llega solo cuando están todas, sin código nuevo.
--      · con trabajador:       empleador,trabajador
--      ·   y prevencionista:   prevencionista,empleador,trabajador
--      · sin trabajador:       empleador            (el documento de la empresa
--      ·   y prevencionista:   prevencionista,empleador   misma, una copia)
--
-- 2. Los tres papeles que Pronexo (Copec Flux) pide y que no estaban en el
--    catálogo: la difusión del mapa de riesgos, de la matriz IPER y del plan
--    de emergencia.
--
-- Se puede pegar dos veces sin romper nada.

insert into plantillas_documento
  (codigo, nombre, clase, firmantes, tipo_documento, requiere_contrato, titulo,
   cuerpo, por_confirmar, orden, activa, actualizado_por, fuente,
   firma_todas_hojas, cambia_contrato, usa_finiquito)
select v.codigo, v.nombre, p.clase, v.firmantes, p.tipo_documento, p.requiere_contrato, p.titulo,
       p.cuerpo, p.por_confirmar, v.orden, true, 'migracion', p.fuente,
       p.firma_todas_hojas, p.cambia_contrato, p.usa_finiquito
  from plantillas_documento p
 cross join (values
   ('prevencion_archivo_empresa',
    'Documento de prevención que firman la empresa y el trabajador',
    'empleador,trabajador', 42),
   ('prevencion_archivo_relator_empresa',
    'Documento de prevención que firman la prevencionista, la empresa y el trabajador',
    'prevencionista,empleador,trabajador', 43),
   ('prevencion_archivo_solo_empresa',
    'Documento de prevención que firma la empresa',
    'empleador', 44),
   ('prevencion_archivo_relator_solo_empresa',
    'Documento de prevención que firman la prevencionista y la empresa',
    'prevencionista,empleador', 45)
 ) as v(codigo, nombre, firmantes, orden)
 where p.codigo = 'prevencion_archivo'
on conflict (codigo) do nothing;

insert into tipos_documento (codigo, nombre, grupo, vence, obligatorio, aplica_a, orden, activo)
values
  ('mapa_riesgos',  'Difusión del mapa de riesgos',                     'prevencion', false, false, 'todos', 350, true),
  ('matriz_iper',   'Difusión de la matriz IPER',                       'prevencion', false, false, 'todos', 360, true),
  ('plan_emergencia_difusion', 'Difusión del plan de emergencia y alarmas', 'prevencion', false, false, 'todos', 370, true)
on conflict (codigo) do nothing;
