import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crearConsumidor } from "../src/eventos.js";
import { registro } from "./eventos.test.js";
import { type Entorno, crearEntorno, identidad, uuid } from "./helpers.js";

const admin = identidad("ADMINISTRADOR");
const formulario = (extra: Record<string, unknown> = {}) => ({
  nombreInstitucion: "Huellitas",
  correo: "Refugio@Example.com",
  telefono: "0991234567",
  ubicacion: "Quito, Ecuador",
  ...extra,
});
const solicitarRefugio = (e: Entorno, cuerpo: unknown = formulario()) => e.pedir(null, "POST", "/verifications/shelter", cuerpo);
const lista = async (e: Entorno) => (await e.pedir(admin, "GET", "/verifications")).cuerpo as any[];
const item = (e: Entorno, id: string) => e.items.get(`VERIF#${id}\u0000VERIF`)!;
const hayCandado = (e: Entorno, pk: string) => e.items.has(`${pk}\u0000LOCK`);

const miembro = (e: Entorno) => {
  const m = identidad("MIEMBRO");
  e.mundo.agregarUsuario({ idUsuario: m.idUsuario, nombre: "Ana Pérez", correo: "ana@example.com", telefono: "0991112233" });
  return m;
};

describe("solicitud de refugio (RF-06)", () => {
  it("un visitante crea una solicitud pendiente sin cuenta; el correo queda reservado en minúsculas", async () => {
    const e = crearEntorno();
    const r = await solicitarRefugio(e);
    assert.equal(r.estado, 201);
    const v = item(e, r.cuerpo.idSolicitud);
    assert.equal(v.tipo, "refugio");
    assert.equal(v.estado, "pendiente");
    assert.equal(v.correoSolicitante, "refugio@example.com");
    assert.equal(v.idUsuario, undefined);
    assert.equal((v.datosRegistro as any).nombreInstitucion, "Huellitas");
    assert.equal((v.datosRegistro as any).correo, undefined); // el correo no se repite en el JSON
    assert.ok(hayCandado(e, "PENDING#SHELTER#refugio@example.com"));
    assert.equal(e.mundo.llamadas.filter((l) => l.op === "crearCuentaRefugio").length, 0); // no se crea cuenta
    const { operacionesRequests } = await import("../src/internal.js");
    const ctx = { caller: "auth" as const, requestId: "t" };
    const ops = operacionesRequests(e.dep);
    assert.deepEqual(await ops.existeSolicitudRefugioPendiente({ correo: "refugio@example.com" }, ctx), { existe: true });
    assert.deepEqual(await ops.existeSolicitudRefugioPendiente({ correo: "otro@example.com" }, ctx), { existe: false });
  });

  it("valida el formulario con detalle por campo", async () => {
    const e = crearEntorno();
    const casos: [Record<string, unknown>, string][] = [
      [{ nombreInstitucion: "x".repeat(121) }, "nombreInstitucion"],
      [{ nombreInstitucion: "" }, "nombreInstitucion"],
      [{ telefono: "0812345678" }, "telefono"],
      [{ telefono: "099123" }, "telefono"],
      [{ ubicacion: "u".repeat(256) }, "ubicacion"],
      [{ correo: "no-es-correo" }, "correo"],
      [{ fechaCreacion: "2027-01-01" }, "fechaCreacion"],
      [{ paginaWeb: "ftp://sitio.org" }, "paginaWeb"],
      [{ paginaWeb: "javascript:alert(1)" }, "paginaWeb"],
      [{ descripcion: "d".repeat(501) }, "descripcion"],
      [{ fotoClave: "http://malo/x.jpg" }, "fotoClave"],
    ];
    for (const [extra, campo] of casos) {
      const r = await solicitarRefugio(e, formulario(extra));
      assert.equal(r.estado, 400, campo);
      assert.equal(r.cuerpo.codigo, "VALIDACION");
      assert.ok(r.cuerpo.detalles.some((d: any) => d.campo === campo), `${campo}: ${JSON.stringify(r.cuerpo.detalles)}`);
    }
    // Los campos opcionales vacíos (como los envía el formulario) se aceptan.
    assert.equal((await solicitarRefugio(e, formulario({ fechaCreacion: "", paginaWeb: "", descripcion: "" }))).estado, 201);
  });

  it("rechaza un correo que ya es una cuenta o que ya tiene una solicitud pendiente (sin distinguir mayúsculas)", async () => {
    const e = crearEntorno();
    e.mundo.cuentasConCorreo.add("cuenta@example.com");
    const cuenta = await solicitarRefugio(e, formulario({ correo: "CUENTA@example.com" }));
    assert.equal(cuenta.estado, 409);
    assert.equal(cuenta.cuerpo.mensaje, "El correo ya está registrado.");
    assert.equal(cuenta.cuerpo.detalles[0].campo, "correo");

    assert.equal((await solicitarRefugio(e)).estado, 201);
    const repetida = await solicitarRefugio(e, formulario({ correo: "REFUGIO@EXAMPLE.COM" }));
    assert.equal(repetida.estado, 409);
    assert.equal(repetida.cuerpo.mensaje, "Ya existe una solicitud pendiente con este correo.");
  });

  it("dos solicitudes simultáneas con el mismo correo: solo una", async () => {
    const e = crearEntorno();
    const r = await Promise.all([solicitarRefugio(e), solicitarRefugio(e, formulario({ correo: "refugio@example.com" }))]);
    assert.deepEqual(r.map((x) => x.estado).sort(), [201, 409]);
  });

  it("guarda la foto promoviéndola de tmp/; si el almacenamiento falla no registra la solicitud", async () => {
    const e = crearEntorno();
    const { clave } = await e.dep.almacenamiento!.subirTemporal(new Uint8Array([1]));
    const r = await solicitarRefugio(e, formulario({ fotoClave: clave }));
    assert.equal(r.estado, 201);
    const foto = (item(e, r.cuerpo.idSolicitud).datosRegistro as any).fotoPerfilUrl as string;
    assert.match(foto, /^solicitudes-refugio\/.+\.jpg$/);
    assert.ok(e.fotos.objetos.has(foto));
    assert.ok(!e.fotos.objetos.has(clave));

    const e2 = crearEntorno();
    const r2 = await solicitarRefugio(e2, formulario({ fotoClave: `tmp/${uuid()}.jpg` })); // no existe: la promoción falla
    assert.equal(r2.estado, 500);
    assert.equal([...e2.items.keys()].filter((k) => k.startsWith("VERIF#") || k.startsWith("PENDING#")).length, 0);
  });

  it("si Auth no responde, DEPENDENCIA_NO_DISPONIBLE y no se registra", async () => {
    const e = crearEntorno();
    e.mundo.caidos.add("auth");
    const r = await solicitarRefugio(e);
    assert.equal(r.estado, 502);
    assert.equal(r.cuerpo.codigo, "DEPENDENCIA_NO_DISPONIBLE");
    assert.equal([...e.items.keys()].filter((k) => k.startsWith("PENDING#")).length, 0);
  });

  it("la foto se sube por la ruta pública a tmp/", async () => {
    const e = crearEntorno();
    const f = new FormData();
    f.set("foto", new File([new Uint8Array([1, 2, 3])], "x.jpg", { type: "image/jpeg" }));
    const res = await e.app.request("/verifications/shelter/photo", { method: "POST", body: f });
    assert.equal(res.status, 201);
    assert.match((await res.json()).clave, /^tmp\//);
    assert.equal((await e.app.request("/verifications/shelter/photo", { method: "POST", body: new FormData() })).status, 400);
  });
});

describe("solicitud de rescatista (RF-24)", () => {
  it("solo un MIEMBRO la crea; una sola pendiente; mientras tanto sigue publicando y adoptando", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    for (const rol of ["RESCATISTA", "REFUGIO", "ADMINISTRADOR"] as const) {
      assert.equal((await e.pedir(identidad(rol), "POST", "/verifications/rescuer")).estado, 403, rol);
    }
    assert.equal((await e.pedir(null, "POST", "/verifications/rescuer")).estado, 401);
    const r = await e.pedir(m, "POST", "/verifications/rescuer");
    assert.equal(r.estado, 201);
    assert.equal(item(e, r.cuerpo.idSolicitud).idUsuario, m.idUsuario);
    assert.equal(item(e, r.cuerpo.idSolicitud).datosRegistro, undefined);
    const otra = await e.pedir(m, "POST", "/verifications/rescuer");
    assert.equal(otra.estado, 409);
    assert.equal(otra.cuerpo.mensaje, "Ya tienes una solicitud de verificación pendiente.");
    // RN-36: la pendiente no impide adoptar.
    const perro = e.mundo.agregarPerro({ idPublicador: uuid() });
    assert.equal((await e.pedir(m, "POST", "/adoptions", { idPerro: perro.idPerro, confirmacion: true })).estado, 201);
  });

  it("tras un rechazo hay que esperar 5 minutos; luego puede volver a solicitar", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    const id = (await e.pedir(m, "POST", "/verifications/rescuer")).cuerpo.idSolicitud;
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/reject`)).estado, 204);
    e.avanzar(4 * 60_000);
    const pronto = await e.pedir(m, "POST", "/verifications/rescuer");
    assert.equal(pronto.estado, 409);
    assert.equal(pronto.cuerpo.mensaje, "Podrás enviar una nueva solicitud en unos minutos.");
    const mia = (await e.pedir(m, "GET", "/verifications/mine")).cuerpo.solicitud;
    assert.equal(mia.estado, "rechazada");
    assert.equal(mia.puedeSolicitarEn, new Date(e.reloj.ahora.getTime() + 60_000).toISOString());
    e.avanzar(61_000);
    assert.equal((await e.pedir(m, "POST", "/verifications/rescuer")).estado, 201);
  });

  it("la espera no aplica al refugio: reenvía de inmediato tras un rechazo", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/reject`)).estado, 204);
    assert.equal((await solicitarRefugio(e)).estado, 201);
  });

  it("GET /verifications/mine: sin solicitudes devuelve null y el estado de la última", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    assert.deepEqual((await e.pedir(m, "GET", "/verifications/mine")).cuerpo, { solicitud: null });
    await e.pedir(m, "POST", "/verifications/rescuer");
    assert.equal((await e.pedir(m, "GET", "/verifications/mine")).cuerpo.solicitud.estado, "pendiente");
    assert.equal((await e.pedir(null, "GET", "/verifications/mine")).estado, 401);
  });
});

describe("cola y resolución (RF-25)", () => {
  it("solo el administrador ve la cola y resuelve", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    for (const quien of [null, identidad("MIEMBRO"), identidad("REFUGIO"), identidad("RESCATISTA")]) {
      const esperado = quien ? 403 : 401;
      assert.equal((await e.pedir(quien, "GET", "/verifications")).estado, esperado);
      assert.equal((await e.pedir(quien, "POST", `/verifications/${id}/approve`)).estado, esperado);
      assert.equal((await e.pedir(quien, "POST", `/verifications/${id}/reject`)).estado, esperado);
    }
    assert.equal((await e.pedir(admin, "POST", `/verifications/${uuid()}/approve`)).estado, 404);
  });

  it("lista las pendientes con los datos que muestra la web, más antigua primero, y completa al rescatista desde Auth", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    await e.pedir(m, "POST", "/verifications/rescuer");
    e.avanzar(1000);
    await solicitarRefugio(e, formulario({ paginaWeb: "https://huellitas.org", descripcion: "Rescate", fechaCreacion: "2020-05-01" }));
    const l = await lista(e);
    assert.equal(l.length, 2);
    assert.deepEqual(
      { tipo: l[0].tipo, nombre: l[0].nombre, correo: l[0].correo, telefono: l[0].telefono, estado: l[0].estado },
      { tipo: "rescatista", nombre: "Ana Pérez", correo: "ana@example.com", telefono: "0991112233", estado: "pendiente" },
    );
    assert.equal(l[1].tipo, "refugio");
    assert.deepEqual(
      { nombre: l[1].nombre, correo: l[1].correo, ubicacion: l[1].ubicacion, paginaWeb: l[1].paginaWeb, descripcion: l[1].descripcion },
      { nombre: "Huellitas", correo: "refugio@example.com", ubicacion: "Quito, Ecuador", paginaWeb: "https://huellitas.org", descripcion: "Rescate" },
    );
    // Una resuelta sale de la cola.
    await e.pedir(admin, "POST", `/verifications/${l[1].idSolicitud}/reject`);
    assert.equal((await lista(e)).length, 1);
  });

  it("sin rescatistas pendientes no llama a Auth; si Auth falla con uno pendiente, DEPENDENCIA_NO_DISPONIBLE", async () => {
    const e = crearEntorno();
    await solicitarRefugio(e);
    e.mundo.caidos.add("auth");
    assert.equal((await e.pedir(admin, "GET", "/verifications")).estado, 200);
    e.mundo.caidos.delete("auth");
    await e.pedir(miembro(e), "POST", "/verifications/rescuer");
    e.mundo.caidos.add("auth");
    assert.equal((await e.pedir(admin, "GET", "/verifications")).estado, 502);
  });

  it("aprobar rescatista (F3): una transacción con RescatistaAprobado y el correo de resultado", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    const id = (await e.pedir(m, "POST", "/verifications/rescuer")).cuerpo.idSolicitud;
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/approve`)).estado, 204);
    const v = item(e, id);
    assert.equal(v.estado, "aprobada");
    assert.equal(v.idAdminRevisor, admin.idUsuario);
    assert.ok(v.fechaResolucion);
    assert.ok(!hayCandado(e, `PENDING#RESCUER#${m.idUsuario}`));
    const tipos = e.publicados.map((p) => p.tipo).sort();
    assert.deepEqual(tipos, ["CorreoSolicitado", "RescatistaAprobado"]);
    assert.deepEqual(e.publicados.find((p) => p.tipo === "RescatistaAprobado")!.datos, { idSolicitud: id, idUsuario: m.idUsuario });
    assert.deepEqual(e.publicados.find((p) => p.tipo === "CorreoSolicitado")!.datos, {
      plantilla: "verificacionAprobada",
      para: "ana@example.com",
      datos: { nombre: "Ana Pérez", tipo: "rescatista" },
    });
    // Aprobada pero el rol aún no cambia en la sesión: no puede volver a pedirla.
    assert.equal((await e.pedir(m, "POST", "/verifications/rescuer")).estado, 409);
  });

  it("rechazar rescatista: correo sin motivo y solo cambia la solicitud", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    const id = (await e.pedir(m, "POST", "/verifications/rescuer")).cuerpo.idSolicitud;
    await e.pedir(admin, "POST", `/verifications/${id}/reject`);
    assert.equal(item(e, id).estado, "rechazada");
    assert.deepEqual(e.publicados.map((p) => p.tipo), ["CorreoSolicitado"]);
    const datos = (e.publicados[0].datos as any);
    assert.equal(datos.plantilla, "verificacionRechazada");
    assert.equal(datos.datos.motivo, undefined);
  });

  it("una solicitud ya resuelta responde «La solicitud ya fue resuelta»", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    await e.pedir(admin, "POST", `/verifications/${id}/reject`);
    for (const accion of ["approve", "reject"]) {
      const r = await e.pedir(admin, "POST", `/verifications/${id}/${accion}`);
      assert.equal(r.estado, 409);
      assert.equal(r.cuerpo.mensaje, "La solicitud ya fue resuelta.");
    }
  });

  it("rechazar un refugio no conserva correo ni datos, libera el correo y avisa por correo", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/reject`)).estado, 204);
    const v = item(e, id);
    assert.equal(v.estado, "rechazada");
    assert.equal(v.correoSolicitante, undefined);
    assert.equal(v.datosRegistro, undefined);
    assert.equal(v.idUsuario, undefined);
    assert.ok(v.fechaResolucion); // se conserva siempre
    assert.ok(!hayCandado(e, "PENDING#SHELTER#refugio@example.com"));
    assert.deepEqual(e.publicados[0].datos, {
      plantilla: "verificacionRechazada",
      para: "refugio@example.com",
      datos: { nombre: "Huellitas", tipo: "refugio" },
    });
  });

  it("aprobar un refugio (F2): crea la cuenta con el id de la solicitud como clave, vincula el usuario y anula correo y datos", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e, formulario({ descripcion: "Rescate" }))).cuerpo.idSolicitud;
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/approve`)).estado, 204);
    const llamada = e.mundo.llamadas.find((l) => l.op === "crearCuentaRefugio")!.args as any;
    assert.equal(llamada.idSolicitud, id);
    assert.equal(llamada.correo, "refugio@example.com");
    assert.equal(llamada.refugio.nombreInstitucion, "Huellitas");
    const v = item(e, id);
    assert.equal(v.estado, "aprobada");
    assert.equal(v.idUsuario, e.mundo.cuentasCreadas.get(id)!.idUsuario);
    assert.equal(v.correoSolicitante, undefined);
    assert.equal(v.datosRegistro, undefined);
    assert.ok(!hayCandado(e, "PENDING#SHELTER#refugio@example.com"));
    assert.equal(e.publicados.length, 0); // el correo de aprobación lo envía Auth
  });

  it("aprobar un refugio dos veces no duplica la cuenta (también si falla el paso 3 y se reintenta)", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    // Paso 3 falla una vez: la cuenta existe en Auth pero la solicitud sigue pendiente.
    const transaccion = e.dep.almacen.transaccion;
    let fallar = true;
    e.dep.almacen.transaccion = async (ops) => {
      if (fallar) {
        fallar = false;
        throw new Error("DynamoDB no disponible");
      }
      return transaccion(ops);
    };
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/approve`)).estado, 500);
    assert.equal(item(e, id).estado, "pendiente");
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/approve`)).estado, 204);
    const segunda = await e.pedir(admin, "POST", `/verifications/${id}/approve`);
    assert.equal(segunda.estado, 409);
    assert.equal(e.mundo.cuentasCreadas.size, 1);
    assert.equal(e.mundo.llamadas.filter((l) => l.op === "crearCuentaRefugio").length, 2);
  });

  it("dos administradores aprueban a la vez: uno gana y la cuenta es una sola", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    const r = await Promise.all([e.pedir(admin, "POST", `/verifications/${id}/approve`), e.pedir(identidad("ADMINISTRADOR"), "POST", `/verifications/${id}/approve`)]);
    assert.deepEqual(r.map((x) => x.estado).sort(), [204, 409]);
    assert.equal(e.mundo.cuentasCreadas.size, 1);
  });

  it("si Auth rechaza la creación (correo ya en uso) o no responde, no se resuelve nada", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    e.mundo.cuentasConCorreo.add("refugio@example.com"); // alguien se registró con ese correo entre tanto (F1)
    const conflicto = await e.pedir(admin, "POST", `/verifications/${id}/approve`);
    assert.equal(conflicto.estado, 409);
    e.mundo.cuentasConCorreo.delete("refugio@example.com");
    e.mundo.caidos.add("auth");
    assert.equal((await e.pedir(admin, "POST", `/verifications/${id}/approve`)).estado, 502);
    assert.equal(item(e, id).estado, "pendiente");
    assert.ok(item(e, id).datosRegistro);
    assert.ok(hayCandado(e, "PENDING#SHELTER#refugio@example.com"));
  });

  it("al aprobar vuelve a validar los datos guardados", async () => {
    const e = crearEntorno();
    const id = (await solicitarRefugio(e)).cuerpo.idSolicitud;
    (item(e, id).datosRegistro as any).telefono = "123";
    const r = await e.pedir(admin, "POST", `/verifications/${id}/approve`);
    assert.equal(r.estado, 409);
    assert.equal(item(e, id).estado, "pendiente");
  });
});

describe("eventos que tocan verificaciones", () => {
  it("CuentaEliminada rechaza la solicitud de rescatista pendiente, sin correo y sin reabrirla al restaurar", async () => {
    const e = crearEntorno();
    const m = miembro(e);
    const id = (await e.pedir(m, "POST", "/verifications/rescuer")).cuerpo.idSolicitud;
    const fecha = new Date(e.reloj.ahora.getTime() + 1000).toISOString();
    const consumidor = crearConsumidor(e.dep);
    await consumidor(registro("CuentaEliminada", { idUsuario: m.idUsuario, fechaCambio: fecha }, { fecha }));
    assert.equal(item(e, id).estado, "rechazada");
    assert.ok(!hayCandado(e, `PENDING#RESCUER#${m.idUsuario}`));
    assert.equal(e.publicados.length, 0);
    assert.equal((await lista(e)).length, 0);
    await consumidor(registro("CuentaRestaurada", { idUsuario: m.idUsuario, fechaCambio: fecha }));
    assert.equal(item(e, id).estado, "rechazada");
  });

  it("CorreoSolicitado envía el correo con el adaptador, una sola vez por evento", async () => {
    const e = crearEntorno();
    const evento = registro("CorreoSolicitado", { plantilla: "verificacionRechazada", para: "ana@example.com", datos: { nombre: "Ana", tipo: "rescatista" } });
    const consumidor = crearConsumidor(e.dep);
    assert.deepEqual((await consumidor(evento)).batchItemFailures, []);
    await consumidor(evento);
    assert.equal(e.correos.length, 1);
    assert.equal(e.correos[0].plantilla, "verificacionRechazada");
  });

  it("si el correo falla, el registro vuelve a la cola y se reintenta", async () => {
    const e = crearEntorno();
    let falla = true;
    e.dep.correo = {
      enviar: async (c) => {
        if (falla) throw new Error("SES caído");
        e.correos.push(c);
      },
    };
    const evento = registro("CorreoSolicitado", { plantilla: "verificacionAprobada", para: "ana@example.com", datos: { tipo: "rescatista" } });
    const consumidor = crearConsumidor(e.dep);
    assert.equal((await consumidor(evento)).batchItemFailures.length, 1);
    falla = false;
    assert.equal((await consumidor(evento)).batchItemFailures.length, 0);
    assert.equal(e.correos.length, 1);
  });
});

describe("llamadas a otros servicios", () => {
  it("un ERROR_INTERNO del otro servicio se informa como DEPENDENCIA_NO_DISPONIBLE", async () => {
    const { ApiError } = await import("@adogtame/shared");
    const { conErroresComoDependencia } = await import("@adogtame/shared/internal");
    const interno = conErroresComoDependencia({ llamar: async () => { throw new ApiError(500, "ERROR_INTERNO", "x"); } });
    await assert.rejects(interno.llamar(), (e: any) => e.codigo === "DEPENDENCIA_NO_DISPONIBLE" && e.status === 502);
    const negocio = conErroresComoDependencia({ llamar: async () => { throw new ApiError(409, "CONFLICTO", "x"); } });
    await assert.rejects(negocio.llamar(), (e: any) => e.codigo === "CONFLICTO");
  });
});
