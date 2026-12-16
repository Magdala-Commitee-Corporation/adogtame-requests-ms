import type { ServicioCorreo } from "@adogtame/shared/email";
import type { AlmacenamientoImagenes } from "@adogtame/shared/storage";
import type { Publicador } from "@adogtame/shared/events";
import type { ClienteInterno } from "@adogtame/shared/internal";
import type { Almacen } from "./lib/almacen.js";

/** Lo que necesita la lógica de aplicación. En producción viene de `handlers/`; en las pruebas son simulacros. */
export interface Dependencias {
  almacen: Almacen;
  /** Llamadas internas a `Auth` (puede fallar con `DEPENDENCIA_NO_DISPONIBLE`). */
  auth: Pick<ClienteInterno<"auth">, "llamar">;
  /** Llamadas internas a `Dogs`. */
  dogs: Pick<ClienteInterno<"dogs">, "llamar">;
  /** Foto de la solicitud de refugio (adaptador de almacenamiento). */
  almacenamiento?: AlmacenamientoImagenes;
  /** Envía los resultados de verificación (adaptador de correo; el consumidor de `CorreoSolicitado`). */
  correo?: ServicioCorreo;
  /** Publica los eventos del outbox en SNS. Sin él no se publica (se quedan pendientes). */
  publicar?: Publicador;
  /** Dirección de la aplicación web para los enlaces, sin barra final. */
  webBase: string;
  ahora: () => Date;
  stage?: string;
}
