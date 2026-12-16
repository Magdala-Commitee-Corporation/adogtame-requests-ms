import { type Identidad, ApiError, dependenciaNoDisponible, noEncontrado } from "@adogtame/shared";
import type { EventoSalida } from "@adogtame/shared/events";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { createApp } from "../src/app.js";
import type { Dependencias } from "../src/deps.js";
import { crearAlmacenMemoria } from "./almacen-memoria.js";

export const uuid = () => crypto.randomUUID();
export const identidad = (rol: Identidad["rol"], idUsuario = uuid()): Identidad => ({
  idUsuario,
  rol,
  idPersona: rol === "REFUGIO" ? null : idUsuario,
  idRefugio: rol === "REFUGIO" ? idUsuario : null,
});

export interface PerroFalso {
  idPerro: string;
  nombre: string;
  estado: "disponible" | "adoptado";
  idPublicador: string;
  publicadorEliminado: boolean;
  fotoPrincipal: string | null;
  fechaPublicacion: string;
}
export interface UsuarioFalso {
  idUsuario: string;
  nombre: string;
  telefono: string;
  correo: string;
  fotoPerfilUrl: string | null;
  eliminado: boolean;
}

/** Simulacros de `Auth` y `Dogs`: datos en memoria y llamadas registradas. */
export const crearMundo = () => {
  const perros = new Map<string, PerroFalso>();
  const usuarios = new Map<string, UsuarioFalso>();
  const cuentasConCorreo = new Set<string>();
  const cuentasCreadas = new Map<string, { idUsuario: string; idRefugio: string }>();
  const llamadas: { servicio: string; op: string; args: unknown }[] = [];
  const caidos = new Set<string>();

  const agregarPerro = (p: Partial<PerroFalso> & { idPublicador: string }): PerroFalso => {
    const perro: PerroFalso = {
      idPerro: uuid(),
      nombre: "Luna",
      estado: "disponible",
      publicadorEliminado: false,
      fotoPrincipal: "perros/luna.jpg",
      fechaPublicacion: "2026-12-01T00:00:00.000Z",
      ...p,
    };
    perros.set(perro.idPerro, perro);
    return perro;
  };
  const agregarUsuario = (u: Partial<UsuarioFalso> = {}): UsuarioFalso => {
    const usuario: UsuarioFalso = {
      idUsuario: uuid(),
      nombre: "Ana Pérez",
      telefono: "0991234567",
      correo: "ana@example.com",
      fotoPerfilUrl: null,
      eliminado: false,
      ...u,
    };
    usuarios.set(usuario.idUsuario, usuario);
    return usuario;
  };

  const responder = async (servicio: string, op: string, args: any): Promise<any> => {
    llamadas.push({ servicio, op, args });
    if (caidos.has(servicio)) throw dependenciaNoDisponible(502);
    if (servicio === "dogs" && op === "consultarPerros") {
      return { perros: (args.ids as string[]).map((id) => perros.get(id)).filter(Boolean) };
    }
    if (servicio === "auth" && op === "obtenerContactoSolicitante") {
      return { solicitantes: (args.ids as string[]).map((id) => usuarios.get(id)).filter(Boolean) };
    }
    if (servicio === "auth" && op === "existeCuentaConCorreo") return { existe: cuentasConCorreo.has(args.correo) };
    if (servicio === "auth" && op === "crearCuentaRefugio") {
      if (cuentasConCorreo.has(args.correo) && !cuentasCreadas.has(args.idSolicitud)) {
        throw new ApiError(409, "CONFLICTO", "El correo ya está registrado.");
      }
      const previa = cuentasCreadas.get(args.idSolicitud);
      const cuenta = previa ?? { idUsuario: uuid(), idRefugio: uuid() };
      cuentasCreadas.set(args.idSolicitud, cuenta);
      cuentasConCorreo.add(args.correo);
      return { ...cuenta, creada: !previa };
    }
    throw noEncontrado(`op ${op} no simulada`);
  };

  return {
    perros,
    usuarios,
    cuentasConCorreo,
    cuentasCreadas,
    llamadas,
    caidos,
    agregarPerro,
    agregarUsuario,
    auth: { llamar: (op: string, args: unknown) => responder("auth", op, args) } as unknown as Dependencias["auth"],
    dogs: { llamar: (op: string, args: unknown) => responder("dogs", op, args) } as unknown as Dependencias["dogs"],
  };
};

/** Almacenamiento de fotos en memoria con la misma forma que el adaptador de S3. */
export const crearFotosFalsas = () => {
  const objetos = new Set<string>();
  const almacenamiento: NonNullable<Dependencias["almacenamiento"]> = {
    async subirTemporal() {
      const clave = `tmp/${uuid()}.jpg`;
      objetos.add(clave);
      return { clave, mime: "image/jpeg" };
    },
    async promover(clave, prefijo) {
      if (!objetos.has(clave)) throw new Error("no existe");
      objetos.delete(clave);
      const final = `${prefijo}/${uuid()}.jpg`;
      objetos.add(final);
      return final;
    },
    async eliminar(clave) {
      objetos.delete(clave);
    },
    urlPublica: (clave) => `https://dev.adogtame.vieerr.xyz/fotos/${clave}`,
  };
  return { almacenamiento, objetos };
};

export const WEB = "https://dev.adogtame.vieerr.xyz";

export const crearEntorno = (extra: Partial<Dependencias> = {}) => {
  const memoria = crearAlmacenMemoria();
  const mundo = crearMundo();
  const publicados: EventoSalida[] = [];
  const correos: { plantilla: string; para: string; datos: Record<string, string> }[] = [];
  const fotos = crearFotosFalsas();
  const reloj = { ahora: new Date("2026-12-15T12:00:00.000Z") };
  const dep: Dependencias = {
    almacen: memoria.almacen,
    auth: mundo.auth,
    dogs: mundo.dogs,
    publicar: async (e) => void publicados.push(e),
    correo: { enviar: async (c) => void correos.push(c) },
    almacenamiento: fotos.almacenamiento,
    webBase: WEB,
    ahora: () => new Date(reloj.ahora),
    stage: "test",
    ...extra,
  };
  const app = createApp(dep);
  const avanzar = (ms: number) => void (reloj.ahora = new Date(reloj.ahora.getTime() + ms));

  /** Hace una petición como `ident` (o visitante) y devuelve estado y cuerpo JSON. */
  const pedir = async (ident: Identidad | null, metodo: string, ruta: string, cuerpo?: unknown) => {
    const res = await app.request(
      ruta,
      { method: metodo, ...(cuerpo !== undefined ? { body: JSON.stringify(cuerpo), headers: { "content-type": "application/json" } } : {}) },
      entornoConIdentidad(ident),
    );
    const texto = await res.text();
    return { estado: res.status, cuerpo: texto ? JSON.parse(texto) : null };
  };
  return { dep, app, mundo, items: memoria.items, publicados, correos, fotos, avanzar, reloj, pedir };
};
export type Entorno = ReturnType<typeof crearEntorno>;
