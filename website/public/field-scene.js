// Project the worker's GSM coordinates into a small, fixed set of SVG paths.
// No render loop while idle. The only continuous motion is the CSS wind animation.
const NS = "http://www.w3.org/2000/svg";
const radians = Math.PI / 180;
function element(name, attrs) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export function mountField(root) {
  const svg = root.querySelector(".live-svg");
  const controls = root.querySelector("[data-orbit]");
  const label = controls.querySelector("output");
  const detail = root.querySelector("[data-field-detail]");
  const compact = innerWidth < 760 || navigator.hardwareConcurrency <= 4 || navigator.deviceMemory <= 4;
  const layer = element("g", { class: "projection", fill: "none", "stroke-linejoin": "round" });
  const paths = {};
  const path = key => {
    paths[key] = element("path", { class: "orbit-" + key });
    layer.append(paths[key]);
  };
  for (const key of ["wind", "shell", "closedBack", "openBack", "closed", "open"]) path(key);
  layer.append(element("circle", { r: 27, cx: 400, cy: 225, fill: "#050505", stroke: "#faf9f1" }));
  layer.append(element("path", { d: "M400 198A27 27 0 0 0 400 252Q363 225 400 198", fill: "#f3f0e8", opacity: .85 }));
  for (const key of ["grid", "oval"]) path(key);
  svg.append(layer);
  const worker = new Worker("/field-worker.js");
  const controller = new AbortController();
  const listen = (el, type, fn) => el.addEventListener(type, fn, { signal: controller.signal });
  let yaw = -16, pitch = 9, drag, frame, model, latest, key, expiry, watchdog, id = 0;
  const desc = svg.querySelector("desc");
  const original = desc.textContent;
  function draw() {
    frame = 0;
    if (!model) return;
    const sy = Math.sin(yaw * radians), cy = Math.cos(yaw * radians);
    const sp = Math.sin(pitch * radians), cp = Math.cos(pitch * radians);
    const data = { wind: "", shell: "", closedBack: "", openBack: "", grid: "", oval: "", closed: "", open: "" };
    for (const { kind, xyz } of model.curves) {
      let prior = "", target = "";
      for (let i = 0; i < xyz.length; i += 3) {
        const x = xyz[i], y = xyz[i + 1], z = xyz[i + 2];
        const depth = x * sy + y * cy;
        const far = depth * cp + z * sp < 0;
        if (far && (kind === "grid" || kind === "oval")) { prior = ""; continue; }
        const u = 400 - x * cy + y * sy;
        const v = 225 - z * cp + depth * sp;
        const next = far && (kind === "closed" || kind === "open") ? kind + "Back" : kind;
        const point = Math.round(u * 10) / 10 + " " + Math.round(v * 10) / 10;
        if (!prior) data[next] += "M" + point;
        else data[next] += (target === next ? "L" : "M" + prior + "L") + point;
        target = next;
        prior = point;
      }
    }
    for (const name in paths) paths[name].setAttribute("d", data[name]);
    label.textContent = Math.round(yaw) + "° / " + Math.round(pitch) + "°";
    root.dataset.azimuth = String(Math.round(yaw));
  }
  function rotate(a, b) {
    yaw = ((a + 540) % 360) - 180;
    pitch = Math.max(-80, Math.min(80, b));
    if (!frame) {
      frame = requestAnimationFrame(draw);
      root.dispatchEvent(new Event("field-rotated", { bubbles: true }));
    }
  }
  listen(svg, "pointerdown", e => {
    if (!model || !e.isPrimary || e.button !== 0) return;
    svg.setPointerCapture(e.pointerId);
    drag = [e.clientX, e.clientY, yaw, pitch];
  });
  listen(svg, "pointermove", e => {
    if (!drag || !svg.hasPointerCapture(e.pointerId)) return;
    rotate(drag[2] + (e.clientX - drag[0]) * .45, drag[3] - (e.clientY - drag[1]) * .35);
  });
  listen(svg, "lostpointercapture", () => { drag = null; });
  listen(controls, "click", e => {
    const action = e.target.dataset.turn;
    if (action === "reset") rotate(-16, 9);
    else if (action === "up" || action === "down") rotate(yaw, pitch + (action === "up" ? 10 : -10));
    else if (action === "15" || action === "-15") rotate(yaw + Number(action), pitch);
  });
  listen(controls, "keydown", e => {
    const delta = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
    if (delta) { e.preventDefault(); rotate(yaw + delta[0], pitch + delta[1]); }
  });

  function reset() {
    id++;
    key = model = null;
    clearTimeout(expiry);
    clearTimeout(watchdog);
    controls.hidden = detail.hidden = true;
    delete root.dataset.model;
    delete root.dataset.arrivalSpeed;
    svg.setAttribute("viewBox", "0 0 960 380");
    desc.textContent = original;
  }
  function dispose() {
    reset();
    controller.abort();
    cancelAnimationFrame(frame);
    worker.terminate();
    layer.remove();
  }
  function describe() {
    const a = latest.arriving;
    root.dataset.arrivalSpeed = a.speed;
    detail.querySelector("strong").textContent = "Estimated at Earth · " + a.arrivedAt.slice(11, 16) + " UTC";
    const strip = detail.querySelector(".field-estimate > span");
    const values = [
      ["Wind", Math.round(a.speed) + " km/s"], ["Bz", a.bz.toFixed(1) + " nT"],
      ["Pressure", a.dynamicPressure.toFixed(2) + " nPa"], ["Boundary", model.r0.toFixed(1) + " Rᴇ"],
    ];
    for (const [i, [label, value]] of values.entries()) {
      if (!strip.children[i]) {
        const cell = document.createElement("span");
        cell.append(label, document.createElement("b"));
        strip.append(cell);
      }
      const reading = strip.children[i].lastElementChild;
      if (reading.textContent !== value) reading.textContent = value;
    }
    const wind = paths.wind.getAnimations?.()[0];
    wind?.updatePlaybackRate?.(Math.max(.5, Math.min(2, a.speed / 450)));
  }
  worker.onmessage = ({ data }) => {
    if (data.id !== id || !root.isConnected) return;
    clearTimeout(watchdog);
    model = data;
    root.dataset.model = compact ? "compact" : "full";
    root.dataset.traceMs = data.traceMs.toFixed(1);
    root.dataset.lines = data.lines;
    controls.hidden = detail.hidden = false;
    svg.setAttribute("viewBox", compact ? "133 0 550 450" : "0 0 940 450");
    desc.textContent = "Projected field model driven by propagated NOAA solar wind. Distances compressed. Drag to orbit or use the rotation controls.";
    draw();
    describe();
  };
  worker.onerror = () => {
    reset();
    worker.terminate();
    // Let the next fresh poll retry the worker if its asset was briefly unavailable.
    root.dispatchEvent(new Event("field-unavailable"));
  };
  function update(field, elapsed) {
    if (!field || field.validForMs <= elapsed) return reset();
    latest = field;
    clearTimeout(expiry);
    expiry = setTimeout(reset, field.validForMs - elapsed);
    const next = JSON.stringify([field.arriving.arrivedAt, field.drivers]);
    if (next === key) { if (model) describe(); return; }
    key = next;
    clearTimeout(watchdog);
    watchdog = setTimeout(reset, 5000);
    worker.postMessage({ id: ++id, compact, drivers: field.drivers, epoch: Date.parse(field.arriving.arrivedAt) });
  }
  return { update, dispose };
}
