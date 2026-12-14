-- La prevencionista firma primero, y después firma el guardia.
--
-- Lo pidió Karen Mura el 14-12-2026: en documentos como la difusión o la
-- entrega de EPP ella es quien entrega y explica, y el papel tiene que llevar
-- su firma además de la del trabajador. Antes de esto los mandaba sin su
-- firma, o los firmaba en papel aparte.
--
-- Dos piezas:
--
-- 1. Una plantilla igual a `prevencion_archivo`, pero con dos firmantes:
--    `prevencionista,trabajador`. Es el mismo camino por el que contratos y
--    anexos ya llevan la firma de la empresa (`archivo_con_empresa`): el
--    estado «firmado» llega solo cuando están las dos, sin código nuevo.
--
-- 2. La firma guardada de cada cuenta que puede firmar así. Se dibuja una vez
--    y **no se pone sola**: en cada envío la prevencionista marca que quiere
--    firmar y lo confirma, y queda anotado. Lo que hace valer una firma
--    electrónica simple es el acto de firmar con la propia cuenta, no el
--    trazo; el trazo guardado solo evita dibujarlo doce veces.
--
-- Se puede pegar dos veces sin romper nada.

insert into plantillas_documento
  (codigo, nombre, clase, firmantes, tipo_documento, requiere_contrato, titulo,
   cuerpo, por_confirmar, orden, activa, actualizado_por, fuente,
   firma_todas_hojas, cambia_contrato, usa_finiquito)
select 'prevencion_archivo_relator',
       'Documento de prevención que firman la prevencionista y el trabajador',
       clase, 'prevencionista,trabajador', tipo_documento, requiere_contrato, titulo,
       cuerpo, por_confirmar, 41, true, 'migracion', fuente,
       firma_todas_hojas, cambia_contrato, usa_finiquito
  from plantillas_documento
 where codigo = 'prevencion_archivo'
on conflict (codigo) do nothing;

create table if not exists firmas_guardadas (
  usuario        text primary key references usuarios(usuario) on delete cascade,
  imagen         text not null,          -- data:image/png;base64,…
  nombre         text not null,          -- como sale impreso bajo la firma
  rut            text,
  cargo          text not null default 'Prevencionista de riesgos',
  actualizada_en timestamptz not null default now()
);

-- Igual que el resto: solo el Worker, con la llave de servicio, la lee.
alter table firmas_guardadas enable row level security;
