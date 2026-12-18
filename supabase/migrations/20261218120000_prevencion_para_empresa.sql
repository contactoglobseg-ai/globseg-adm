-- Documentos de prevención que firma la empresa, sin trabajador.
--
-- Lo pidió la gerencia el 18-12-2026: hay papeles —el mapa de riesgos (MIPER),
-- el programa anual, un procedimiento— que no firma ningún guardia sino el
-- representante legal, José Garrido. La prevencionista los manda desde
-- Prevención y a José le aparecen en el Inicio del panel, en «Documentos por
-- firmar», junto con los contratos y anexos que ya esperaban su firma.
--
-- Mismo camino que `archivo_con_empresa`: una plantilla con sus firmantes, y
-- «firmado» llega solo cuando están todas.
--
--   prevencion_para_empresa          → firma solo la empresa
--   prevencion_para_empresa_relator  → firma la prevencionista (elaboró) y la
--                                      empresa (aprobó)
--
-- La vista de envíos suma el nombre del documento cuando no hay tipo de
-- trabajador: un MIPER no es un tipo de `tipos_documento`.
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
   ('prevencion_para_empresa',
    'Documento de prevención que firma la empresa', 'empleador', 42),
   ('prevencion_para_empresa_relator',
    'Documento de prevención que firman la prevencionista y la empresa', 'prevencionista,empleador', 43)
 ) as v(codigo, nombre, firmantes, orden)
 where p.codigo = 'prevencion_archivo'
on conflict (codigo) do nothing;

create or replace view v_envios_prevencion as
 select g.envio_id,
    min(g.creado_en) as creado_en,
    min(g.creado_por) as creado_por,
    min(g.tipo_documento) as tipo_documento,
    coalesce(min(td.nombre), min(g.datos ->> 'tipo_nombre')) as tipo_nombre,
    min(g.archivo_nombre) as archivo_nombre,
    min(g.archivo_paginas) as archivo_paginas,
    count(*) as total,
    count(*) filter (where g.estado = 'firmado') as firmados,
    count(*) filter (where g.estado = 'por_firmar') as por_firmar,
    count(*) filter (where g.estado = 'anulado') as anulados,
    bool_or(g.trabajador_id is null) as para_empresa
   from documentos_generados g
     left join tipos_documento td on td.codigo = g.tipo_documento
  where g.envio_id is not null
  group by g.envio_id;
