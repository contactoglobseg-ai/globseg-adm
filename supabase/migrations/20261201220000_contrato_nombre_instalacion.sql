-- Contrato de trabajo: nombra la instalación además de su dirección.
--
-- Antes: «…ubicado en Av. Grecia 1000, comuna de Antofagasta, Región…».
-- Ahora: «…ubicado en COPEC ANTF, Av. Grecia 1000, comuna de Antofagasta…».
-- El campo `lugar_instalacion` lo arma src/plantillas.js (datosLaborales).
-- Solo cambia los contratos que se generen desde ahora: cada documento ya
-- generado guarda su propio texto.
--
-- Se puede correr más de una vez: la segunda no encuentra qué reemplazar.
update plantillas_documento
set cuerpo = replace(cuerpo, 'ubicado en {{lugar_trabajo}}', 'ubicado en {{lugar_instalacion}}')
where codigo = 'contrato_trabajo';
