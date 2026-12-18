-- La prevencionista firma y pide la firma de José Garrido.
--
-- Lo pidió la gerencia el 18-12-2026: cuando Karen firma un documento de un
-- trabajador —al mandarlo o después—, que pueda marcar «José Garrido también
-- debe firmar». Ese documento pasa a esperar la firma de la empresa y le
-- aparece a José en el Inicio del panel, en «Documentos por firmar».
--
-- Es una plantilla más, con los tres firmantes. «Firmado» llega cuando están
-- los tres. Se puede pegar dos veces sin romper nada.

insert into plantillas_documento
  (codigo, nombre, clase, firmantes, tipo_documento, requiere_contrato, titulo,
   cuerpo, por_confirmar, orden, activa, actualizado_por, fuente,
   firma_todas_hojas, cambia_contrato, usa_finiquito)
select 'prevencion_archivo_relator_empresa',
       'Documento de prevención que firman la prevencionista, el trabajador y la empresa',
       clase, 'prevencionista,trabajador,empleador', tipo_documento, requiere_contrato, titulo,
       cuerpo, por_confirmar, 44, true, 'migracion', fuente,
       firma_todas_hojas, cambia_contrato, usa_finiquito
  from plantillas_documento
 where codigo = 'prevencion_archivo'
on conflict (codigo) do nothing;
