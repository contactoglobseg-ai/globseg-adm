"use strict";
/* Compartido por el panel (Operaciones → Turnos extra) y por turnos.html,
   la página aparte que José instala en el celular. Usa los ayudantes de comun.js. */

// ---------------------------------------------------------------- turnos extra
/*
 * Turnos extra de los guardias (30-12-2026, pedido de José Garrido, que los
 * anotaba en papel). Se registra el guardia, la fecha, la instalación y el
 * monto; abajo queda el mes ordenado, el resumen por guardia y el total, y se
 * descarga en Excel para la liquidación. Solo José y Joaquín la ven.
 */
const TEX = { mes: null, ultimo: null };
const hoyChile = () => {
  const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 10);
};
const mesTexto = m => {
  const [a, n] = m.split("-").map(Number);
  return ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"][n - 1] + " " + a;
};
const fechaDM = f => f.split("-").reverse().join("-");
const rutBonito = r => {
  const t = String(r || "").replace(/[^0-9kK]/g, "").toUpperCase();
  if (t.length < 2) return t;
  return t.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "-" + t.slice(-1);
};

async function pintarTurnosExtra(mensaje) {
  TEX.mes = TEX.mes || hoyChile().slice(0, 7);
  $("#app").innerHTML = `<p class="vacio">Cargando…</p>`;
  let D;
  try { D = await pedir(`/turnos-extra?mes=${TEX.mes}`); }
  catch (e) { $("#app").innerHTML = aviso("mal", "No se pudieron cargar los turnos extra", e.message); return; }
  TEX.datos = D;
  const ultimoMonto = {};
  for (const t of [...D.turnos].reverse()) ultimoMonto[t.trabajador_id] = t.monto;
  const meses = [];
  { const [a, m] = hoyChile().slice(0, 7).split("-").map(Number);
    for (let i = 0; i < 13; i++) { const d = new Date(Date.UTC(a, m - 1 - i, 1)); meses.push(d.toISOString().slice(0, 7)); } }
  const ult = TEX.ultimo || {};
  const registra = D.puede_registrar !== false;
  $("#app").innerHTML = `
    ${registra ? "" : aviso("ojo", "Solo consulta", "Los turnos extra los registran José y Joaquín Garrido. Su cuenta los puede ver y descargar en Excel.")}
    <section class="caja" style="max-width:860px"${registra ? "" : " hidden"}>
      <div class="caja__tit"><h2>Registrar turno extra</h2>
        <span class="nota">Lo registran solo José y Joaquín</span></div>
      <form id="f-tex">
        <div class="rejilla">
          <label class="campo" style="grid-column:1/-1"><span>Guardia</span>
            <select name="trabajador_id" id="tex-guardia" required>
              <option value="">Elija el guardia…</option>
              ${D.trabajadores.map(t => `<option value="${t.id}" data-inst="${t.instalacion_id || ""}"${String(ult.trabajador_id) === String(t.id) ? " selected" : ""}>${esc(t.nombre)} · ${esc(rutBonito(t.rut))}</option>`).join("")}
            </select></label>
          <label class="campo"><span>Fecha del turno</span>
            <input name="fecha" type="date" required max="${hoyChile()}" value="${esc(ult.fecha || hoyChile())}"></label>
          <label class="campo"><span>Instalación</span>
            <select name="instalacion_id" id="tex-inst" required>
              <option value="">Elija la instalación…</option>
              ${D.instalaciones.map(i => `<option value="${i.id}">${esc(i.nombre)}</option>`).join("")}
            </select></label>
          <label class="campo"><span>Monto a pagar ($)</span>
            <input name="monto" id="tex-monto" type="number" min="1" step="1" required inputmode="numeric" placeholder="Ej: 40000"></label>
        </div>
        <div class="pie-form">
          <button class="bt" type="submit" id="tex-bt">Registrar</button>
          <span class="mensaje" id="tex-msg">${mensaje ? esc(mensaje) : ""}</span>
        </div>
      </form>
    </section>

    <section class="caja">
      <div class="caja__tit"><h2>Turnos extra de ${esc(mesTexto(D.mes))}</h2>
        <span class="nota" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select id="tex-mes" class="bt bt--fino bt--chico">${meses.map(m => `<option value="${m}"${m === D.mes ? " selected" : ""}>${esc(mesTexto(m))}</option>`).join("")}</select>
          ${D.turnos.length ? `<button class="bt bt--fino bt--chico" type="button" id="tex-excel">Descargar Excel</button>` : ""}
        </span></div>
      ${D.turnos.length ? `
      <div class="tex-cifras">
        <div><b>${D.turnos.length}</b><span>${D.turnos.length === 1 ? "turno extra" : "turnos extra"}</span></div>
        <div><b>${D.resumen.length}</b><span>${D.resumen.length === 1 ? "guardia" : "guardias"}</span></div>
        <div><b>${clp(D.total)}</b><span>total a pagar</span></div>
      </div>
      <h3 class="tex-sub">Resumen por guardia</h3>
      <div class="tex-tabla"><table><thead><tr><th>Guardia</th><th class="tex-solo-ancho">RUT</th><th class="num">Turnos</th><th class="num">Total</th></tr></thead>
        <tbody>${D.resumen.map(g => `<tr><td>${esc(g.trabajador)}<span class="sub tex-solo-angosto">${esc(rutBonito(g.rut))}</span></td><td class="nowrap tex-solo-ancho">${esc(rutBonito(g.rut))}</td>
          <td class="num">${g.turnos}</td><td class="num nowrap">${clp(g.total)}</td></tr>`).join("")}
          <tr class="tex-total"><td>Total</td><td class="tex-solo-ancho"></td><td class="num">${D.turnos.length}</td><td class="num nowrap">${clp(D.total)}</td></tr>
        </tbody></table></div>
      <h3 class="tex-sub">Detalle</h3>
      <div class="tex-tabla"><table><thead><tr><th>Fecha</th><th>Guardia</th><th class="tex-solo-ancho">Instalación</th><th class="num">Monto</th><th></th></tr></thead>
        <tbody>${D.turnos.map(t => `<tr><td class="nowrap">${fechaDM(t.fecha)}</td><td>${esc(t.trabajador)}<span class="sub tex-solo-angosto">${esc(t.instalacion)}</span></td>
          <td class="tex-solo-ancho">${esc(t.instalacion)}</td><td class="num nowrap">${clp(t.monto)}</td>
          <td class="nowrap">${registra ? `<button class="bt bt--fino bt--chico" type="button" data-tex-quitar="${t.id}">Quitar</button>` : ""}</td></tr>`).join("")}
        </tbody></table></div>` : `<p class="vacio">No hay turnos extra registrados en ${esc(mesTexto(D.mes))}.</p>`}
    </section>`;

  const guardia = $("#tex-guardia"), inst = $("#tex-inst"), monto = $("#tex-monto");
  const alElegir = () => {
    const op = guardia.selectedOptions[0];
    if (op && op.dataset.inst && !TEX.instFija) inst.value = op.dataset.inst;
    const id = guardia.value;
    if (id && ultimoMonto[id] && !monto.value) monto.value = ultimoMonto[id];
  };
  guardia.onchange = () => { TEX.instFija = false; monto.value = ""; alElegir(); };
  inst.onchange = () => { TEX.instFija = true; };
  if (ult.instalacion_id) inst.value = ult.instalacion_id;
  alElegir();
  $("#tex-mes").onchange = e => { TEX.mes = e.target.value; pintarTurnosExtra(); };

  $("#f-tex").onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const datos = { trabajador_id: Number(f.get("trabajador_id")), instalacion_id: Number(f.get("instalacion_id")),
                    fecha: f.get("fecha"), monto: Number(f.get("monto")) };
    const msg = $("#tex-msg"), bt = $("#tex-bt");
    const enviar = async confirmar => {
      const r = await fetch("/api/turnos-extra", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...datos, confirmar }) });
      return { r, c: await r.json().catch(() => ({})) };
    };
    try {
      bt.disabled = true; msg.textContent = "Guardando…";
      let { r, c } = await enviar(false);
      if (r.status === 409 && c.duplicado) {
        if (!confirm(c.error + "\n\n¿Registrar otro turno extra ese mismo día?")) { msg.textContent = "No se registró."; bt.disabled = false; return; }
        ({ r, c } = await enviar(true));
      }
      if (!r.ok) throw new Error(c.error || `Error ${r.status}`);
      const nombre = guardia.selectedOptions[0].textContent.split(" · ")[0];
      TEX.ultimo = { fecha: datos.fecha, instalacion_id: datos.instalacion_id };
      TEX.mes = datos.fecha.slice(0, 7); TEX.instFija = false;
      await pintarTurnosExtra(`Listo: ${nombre}, ${fechaDM(datos.fecha)}, ${clp(datos.monto)}.`);
    } catch (e) { msg.textContent = e.message; bt.disabled = false; }
  };

  for (const b of document.querySelectorAll("[data-tex-quitar]")) {
    b.onclick = async () => {
      const t = D.turnos.find(x => String(x.id) === b.dataset.texQuitar);
      if (!confirm(`¿Quitar el turno extra de ${t.trabajador} del ${fechaDM(t.fecha)} por ${clp(t.monto)}?`)) return;
      try { await pedir(`/turnos-extra/${t.id}`, { method: "DELETE" }); await pintarTurnosExtra("Turno extra quitado."); }
      catch (e) { $("#tex-msg").textContent = e.message; }
    };
  }
  if ($("#tex-excel")) $("#tex-excel").onclick = () => bajarTurnosExtraExcel(D).catch(e => { $("#tex-msg").textContent = e.message; });
}

async function bajarTurnosExtraExcel(D) {
  await cargarScript(SHEETJS, "el generador de Excel");
  const XLSX = window.XLSX;
  if (!XLSX) throw new Error("No se pudo cargar el generador de Excel.");
  const libro = XLSX.utils.book_new();
  const resumen = [["Turnos extra de " + mesTexto(D.mes)], [],
    ["Guardia", "RUT", "Turnos", "Total"],
    ...D.resumen.map(g => [g.trabajador, rutBonito(g.rut), g.turnos, g.total]),
    ["Total", "", D.turnos.length, D.total]];
  const h1 = XLSX.utils.aoa_to_sheet(resumen);
  h1["!cols"] = [{ wch: 38 }, { wch: 14 }, { wch: 8 }, { wch: 12 }];
  for (let i = 3; i < resumen.length; i++) { const c = h1[XLSX.utils.encode_cell({ r: i, c: 3 })]; if (c) c.z = '"$"#,##0'; }
  XLSX.utils.book_append_sheet(libro, h1, "Resumen");
  const detalle = [["Fecha", "Guardia", "RUT", "Instalación", "Monto", "Registró"],
    ...[...D.turnos].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.trabajador.localeCompare(b.trabajador, "es"))
      .map(t => { const [y, m, d] = t.fecha.split("-").map(Number);
        return [new Date(Date.UTC(y, m - 1, d)), t.trabajador, rutBonito(t.rut), t.instalacion, t.monto, t.registrado_por]; })];
  const h2 = XLSX.utils.aoa_to_sheet(detalle, { cellDates: true });
  h2["!cols"] = [{ wch: 11 }, { wch: 38 }, { wch: 14 }, { wch: 34 }, { wch: 12 }, { wch: 12 }];
  for (let i = 1; i < detalle.length; i++) {
    const f = h2[XLSX.utils.encode_cell({ r: i, c: 0 })]; if (f) f.z = "dd-mm-yyyy";
    const m = h2[XLSX.utils.encode_cell({ r: i, c: 4 })]; if (m) m.z = '"$"#,##0';
  }
  h2["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: detalle.length - 1, c: 5 } }) };
  XLSX.utils.book_append_sheet(libro, h2, "Detalle");
  XLSX.writeFile(libro, `turnos extra ${D.mes}.xlsx`);
}
