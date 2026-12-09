# Cómo activar Contabilidad

Contabilidad (adm.seggarridos.com/contabilidad) muestra lo que dice el Sistema
Contable de GLOBSEG SPA (empresa 43):

- **Resumen para gerencia:** dinero en el banco, próximo cobro, ingresos contra gastos de cada mes, combustible y mantención de vehículos.
- **Flujo de caja:** las cuentas se clasifican en gasto fijo o variable, la proyección es el promedio de 3 meses y se pueden escribir provisiones a mano.
- **Balance general, estado de resultados, deudores por venta y proveedores por pagar.**

La abre el permiso **Facturación**, el mismo de Cobranza. Las cifras se leen
del Sistema Contable cada vez que se abre la página (con una caché de 10
minutos) y no se guardan en Supabase.

Hacen falta dos pasos, una sola vez.

## 1. El token del Sistema Contable (obligatorio)

Sin este token la página abre pero dice «Falta conectar el Sistema Contable».

1. En el Sistema Contable, entra a **Configuración Cuenta → Aplicaciones conectadas** y crea un token nuevo.
   - Déjalo **de solo lectura**: no actives la escritura. Esta pantalla no escribe nada en el Sistema Contable.
   - Ponle un nombre que se reconozca, por ejemplo `adm.seggarridos.com`.
2. En Cloudflare, entra a **Workers & Pages → globseg-adm → Settings → Variables and Secrets** y agrega un **secreto** (tipo *Secret*, no texto):
   - Nombre: `SC_API_TOKEN`
   - Valor: el token del paso anterior.

   O, desde la carpeta del proyecto: `npx wrangler secret put SC_API_TOKEN`.
3. El token **vence al año**. Cuando venza, la página va a decir que el Sistema Contable rechazó el token: hay que crear uno nuevo y reemplazar el secreto.

La empresa (`SC_EMPRESA = 43`) y la dirección de la API ya están en
`wrangler.jsonc`. El token no va en el código ni en el navegador: solo lo usa
el Worker.

## 2. La tabla de la clasificación (recomendado)

La clasificación de cada cuenta en fijo, variable o fuera del flujo, y las
provisiones, se guardan en la tabla `contabilidad_config`, para que toda la
oficina vea lo mismo. La crea la migración
`supabase/migrations/20261209170000_contabilidad_config.sql`, que se aplica
sola al hacer merge a `main` (workflow «Migraciones»).

Mientras la tabla no exista, la página funciona igual: lo guarda en el
navegador de cada persona y lo avisa en el flujo de caja.

## Límites del Sistema Contable

La API admite 120 consultas por minuto. Abrir la página cuesta unas 17, y la
respuesta se guarda 10 minutos en la caché del Worker. El botón
**Actualizar** se salta la caché: no conviene usarlo muchas veces seguidas.
