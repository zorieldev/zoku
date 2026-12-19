<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="96" height="96" alt="Logo de Zoku" />

# Zoku

**La app de escritorio pensada para seguir anime en emisión sin esfuerzo: del calendario y el torrent exacto directo al reproductor.**

100% Gratis · 100% Local · Sin cuenta ni registro · Sin anuncios

[English](./README.md) · **Español**

[![Versión](https://img.shields.io/badge/versi%C3%B3n-1.3.0-e6ff00?style=flat-square&labelColor=0d1117)](https://github.com/Zorieldev/zoku/releases)
[![Plataforma](https://img.shields.io/badge/plataforma-Windows%2010%20%2F%2011-00d8ff?style=flat-square&labelColor=0d1117)](https://github.com/Zorieldev/zoku/releases)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&labelColor=0d1117&logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&labelColor=0d1117&logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-Backend-DEA584?style=flat-square&labelColor=0d1117&logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![Licencia: GPL-3.0](https://img.shields.io/badge/licencia-GPL--3.0-blue?style=flat-square&labelColor=0d1117)](./LICENSE)

<p>
  <a href="#características">Características</a> ·
  <a href="#capturas-de-pantalla">Capturas</a> ·
  <a href="#reproductores-externos-compatibles">Reproductores</a> ·
  <a href="#instalación">Instalación</a> ·
  <a href="#compilar-desde-el-código-fuente">Desarrollo</a> ·
  <a href="#arquitectura">Arquitectura</a> ·
  <a href="#privacidad-y-datos-locales">Privacidad</a> ·
  <a href="#reportar-errores-y-sugerencias">Sugerencias</a> ·
  <a href="#licencia">Licencia</a>
</p>

<br />

<img src="docs/screenshots/dashboard.png" alt="Panel de Inicio de Zoku con Continuar viendo, Próximos episodios y Nuevos archivos" width="100%" />

</div>

---

## Pensada para seguir series en emisión

Si ves anime de temporada en local, seguir tus series semana a semana suele significar entrar todos los días a revisar si ya salió el episodio, buscar el torrent a mano filtrando fansubs y calidad, y ordenar carpetas después.

**Zoku elimina todo ese trabajo manual.** Sabe cuándo se emite cada episodio, busca el torrent exacto en Nyaa según tus fansubs y resolución preferida, vigila tu carpeta de anime en tiempo real y te deja darle a **Play** apenas termina de descargarse.

### Qué es Zoku — y qué no es

- **Centro local de biblioteca y emisiones:** Reúne calendario de salidas, búsqueda de torrents, carpetas locales, avance por episodio, valoraciones y estadísticas en una sola interfaz HUD oscura.
- **Compañero de reproductores externos:** **Zoku no es un reproductor de video integrado.** Lanza cada episodio en tu reproductor de escritorio favorito (**MPV**, **MPC-HC / MPC-BE**, **VLC**, **PotPlayer** o cualquier `.exe`) y lee telemetría en vivo cuando es compatible.
- **Gratis, local y sin cuenta:** Sin registros, sin suscripciones, sin anuncios, sin dependencia de la nube y sin alojar ni transmitir videos. La instalas, eliges tu carpeta y todo queda únicamente en tu PC.

---

## Características

### Emisiones y Radar de Torrents
- **Recientes y Calendario:** Consulta lo emitido hoy y los próximos estrenos junto a su disponibilidad real en disco, diferenciando al instante qué está listo para ver (`Play`) y qué falta descargar (`Available`).
- **Recordatorios nativos y badges:** Notificaciones opcionales de escritorio en Windows cuando se emite un nuevo episodio en seguimiento, además de badges de avisos sin leer en la barra de tareas y la bandeja.
- **Nyaa RSS a tu medida:** Configura feeds por idioma (**Inglés** / **Español**), resolución preferida, presets de fansubs y alias de búsqueda por serie para encontrar el lanzamiento correcto en un clic.
- **Descubrimiento por temporada:** Explora temporadas completas y busca en el catálogo mediante la **API GraphQL de AniList** con deduplicación de peticiones y manejo de límites de tasa.

### Biblioteca local y seguridad de archivos
- **Watcher en tiempo real (`notify` en Rust):** Detecta archivos `.mkv`, `.mp4`, `.avi`, `.webm` y `.mov` al instante mientras ignora descargas incompletas (`.!qb`, `.part`, `.bc!`).
- **Vinculación inteligente y acceso directo:** Asocia carpetas automáticamente permitiendo corregir vínculos, usar alias en disco, abrir la carpeta local de cada serie y revisar carpetas sueltas.
- **Vista previa Master-Detail en modo Lista:** Al explorar en lista, consulta al instante un panel lateral con tu nota, tiempo visto, curva interactiva de valoraciones por episodio, historial scrolleable de episodios vistos, navegación por teclado y ordenamiento preciso por último visto.
- **Seguro para tus discos:** Desconectar un disco externo nunca borra tu progreso. La limpieza opcional al completar envía los archivos vistos a la **Papelera de reciclaje de Windows** verificando bloqueos antes de actuar.

### Integración con reproductores externos
- **Detección automática:** Encuentra reproductores instalados en Windows (`MPV`, `MPC-HC`, `MPC-BE`, `VLC`, `PotPlayer`), detecta el predeterminado del sistema o acepta cualquier ejecutable.
- **Barra de estado en vivo:** Muestra el episodio en reproducción y lo marca como visto automáticamente al superar el porcentaje configurado.
- **Discord Rich Presence opcional:** Muestra el anime y episodio que estás viendo en tu perfil de Discord mediante comunicación IPC local.

### Diario personal, Historial y Estadísticas
- **Notas, puntuaciones y selección en lote:** Puntúa series y episodios con notas personales, borradores autoguardados, criterios configurables y selección múltiple para marcar o gestionar episodios en *Detalles de la serie*.
- **Historial y 4 pestañas de Estadísticas:** Revisa tu historial por días y meses (incluyendo episodios vistos y series abandonadas) y analiza *Overview*, *Habits* (mapa de calor), *Library* y *Ratings*, filtrables por origen (*All*, *Player*, *Manual*).

### Ergonomía de escritorio y portabilidad
- **Persistencia atómica:** Guarda archivos mediante escritura temporal + renombrado atómico, aislando datos dañados sin sobrescribir registros válidos.
- **Respaldos locales y restauración segura:** Copias de seguridad locales programadas y manuales, exportación/importación e inspección previa antes de restaurar desde *Configuración → Datos*.
- **Exportación XML para MAL y AniList:** Exporta tu lista, progreso, puntuaciones y reseñas cuando quieras desde *Configuración → Datos*.
- **Bilingüe y liviana:** Interfaz y menú de bandeja completos en **Español** e **Inglés**, **inicio automático con Windows** opcional (incluyendo arranque minimizado a la bandeja), instancia única, recorte de memoria al minimizar y aviso opcional de nuevas versiones en GitHub Releases.

---

## Capturas de pantalla

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/recent.png" alt="Vista de Episodios recientes en Zoku" width="100%" />
      <br />
      <sub><strong>Recientes y Calendario</strong> — Emisiones del día cruzadas con tu disco y acceso directo a descarga o reproducción.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/torrents.png" alt="Vista de Torrents con feeds Nyaa RSS en Zoku" width="100%" />
      <br />
      <sub><strong>Torrents</strong> — Feeds RSS de Nyaa filtrados por idioma, fansub y resolución preferida.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/library.png" alt="Vista de cuadrícula de la Biblioteca de Zoku" width="100%" />
      <br />
      <sub><strong>Biblioteca</strong> — Filtra series vinculadas y carpetas locales por estado, archivos u orden.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/anime-details.png" alt="Vista de Detalles de Anime en Zoku" width="100%" />
      <br />
      <sub><strong>Detalles de la serie</strong> — Metadatos, carpeta vinculada, lanzamiento de episodios, valoraciones y notas.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/discover.png" alt="Vista de Explorar por temporada en Zoku" width="100%" />
      <br />
      <sub><strong>Explorar</strong> — Radar de temporadas y búsqueda en el catálogo mediante AniList.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/stats.png" alt="Vista de Estadísticas en Zoku" width="100%" />
      <br />
      <sub><strong>Estadísticas</strong> — Tiempo visto, mapa de calor de hábitos, desglose de biblioteca y distribución de notas.</sub>
    </td>
  </tr>
</table>

---

## Reproductores externos compatibles

| Reproductor | Autodetección | Lanzamiento | Modo de seguimiento | Notas de configuración |
| :--- | :---: | :---: | :--- | :--- |
| **MPV** | Sí | Sí | **Telemetría en vivo (IPC Pipe)** | Recomendado. Posición exacta, pausa/avance/fin de episodio y cambio fluido de archivo sin configuración extra. |
| **MPC-HC / MPC-BE** | Sí | Sí | **Telemetría en vivo (Web Interface)** | Requiere activar *Options → Player → Web Interface* (puerto `13579` por defecto, personalizable). Usa temporizador como respaldo si está desconectado. |
| **VLC** | Sí | Sí | **Proceso + Temporizador estimado** | Detecta el proceso activo del reproductor y estima el avance temporal. |
| **PotPlayer** | Sí | Sí | **Proceso + Temporizador estimado** | Detecta el proceso activo del reproductor y estima el avance temporal. |
| **Otro `.exe` / Predeterminado** | Predeterminado / Manual | Sí | **Proceso + Temporizador estimado** | Compatible con cualquier ejecutable de reproductor de video de escritorio. |

---

## Instalación

### Requisitos
- **Sistema operativo:** Windows 10 o Windows 11 (64 bits)
- **Runtime:** [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (incluido por defecto en Windows 11 y la mayoría de equipos Windows 10)
- **Reproductor:** Un reproductor externo instalado localmente (se recomienda **MPV** para telemetría en vivo)

### Inicio rápido
1. Descarga el último instalador para Windows (`.exe` NSIS) desde [**GitHub Releases**](https://github.com/Zorieldev/zoku/releases).
2. Ejecuta el instalador y abre **Zoku**.
3. Completa el asistente inicial eligiendo tu **carpeta de anime**, tu **reproductor externo** y tus **preferencias de fansubs**.

---

## Compilar desde el código fuente

### Prerrequisitos
- [Node.js](https://nodejs.org/) (v20 o superior recomendado)
- [Toolchain de Rust](https://www.rust-lang.org/tools/install) (`rustup`, `cargo`)
- **Microsoft C++ Build Tools** (Visual Studio Build Tools con *Desarrollo para el escritorio con C++*)
- **WebView2 Runtime**

### Comandos

```bash
# 1. Clonar el repositorio
git clone https://github.com/Zorieldev/zoku.git
cd zoku

# 2. Instalar dependencias del frontend
npm install

# 3. Ejecutar en modo desarrollo (Vite + Tauri)
npm run tauri dev

# 4. Compilar el instalador de producción para Windows (NSIS)
npm run tauri build
```

### Linter y Tests

```bash
# Verificación con ESLint
npm run lint

# Tests unitarios y de integración del frontend (Vitest)
npm test

# Verificación de compilación del frontend
npm run build

# Tests del backend en Rust
cd src-tauri && cargo test
```

---

## Arquitectura

### Stack tecnológico

| Capa | Tecnologías |
| :--- | :--- |
| **Frontend** | React 19, Vite 7, React Router 7, CSS Modules, `i18next` / `react-i18next` |
| **Shell de escritorio** | Tauri v2, WebView2, Bandeja del sistema nativa, Notificaciones nativas y badges en barra de tareas, Control de instancia única |
| **Backend (Rust)** | Tokio, Reqwest, `notify` (watcher de archivos), `rss`, `trash` (Papelera), `winreg`, `windows-sys` |

### Estructura del proyecto

```text
zoku/
├── docs/screenshots/          # Capturas de la aplicación
├── src/
│   ├── assets/                # Recursos de marca y fuentes personalizadas
│   ├── components/            # Primitivos UI, layout, modales (incl. UpdateModal), tarjetas, valoraciones
│   ├── context/               # Providers de Store, Anime, Library, Playback, Rating, Torrent y Updater
│   ├── hooks/                 # Hooks personalizados de React
│   ├── i18n/ & locales/       # Traducciones bilingües (en.json / es.json)
│   ├── pages/                 # Dashboard, Library, AnimeDetails, Discover, Recent, History, Stats, Torrents, Configuration
│   ├── services/              # Cliente AniList, servicio Nyaa, respaldos, inicio automático, Discord RPC, detección/tracking de reproductores, check de releases, XML
│   └── utils/                 # Parseo de archivos, cálculo de progreso, estadísticas, reglas de vinculación
└── src-tauri/
    └── src/
        ├── player_tracking/    # IPC de MPV, Web Interface de MPC, verificación de identidad de procesos
        ├── airing_reminders.rs # Notificaciones nativas en Windows para recordatorios de emisión
        ├── app_store.rs        # Persistencia local JSON y borradores de valoraciones
        ├── atomic_file.rs      # Escritura atómica resistente a fallos
        ├── autostart.rs        # Inicio automático en Windows y arranque minimizado
        ├── backup.rs           # Respaldos locales programados/manuales, inspección y restauración
        ├── discord_rpc.rs      # Cliente local de Discord Rich Presence por Named Pipe
        ├── playback.rs         # Detección de reproductores en Windows, lanzamiento y chequeo de bloqueos
        ├── recent_activity.rs  # Persistencia de actividad reciente de reproducción
        ├── release_check.rs    # Comprobación opcional de nuevas versiones en GitHub Releases
        ├── secure_fs.rs        # Escaneo seguro dentro de la raíz, watcher, apertura de carpetas y Papelera
        ├── settings_exit.rs    # Guardia de cambios sin guardar al salir y ciclo de ventana
        ├── torrent.rs          # Proxy GraphQL de AniList y lector RSS de Nyaa
        ├── tray.rs             # Menú bilingüe de bandeja del sistema en Windows y badges de avisos
        └── xml_export.rs       # Comando de exportación XML para MyAnimeList / AniList
```

---

## Privacidad y datos locales

- **Almacenamiento local:** Tu biblioteca, progreso, notas personales, puntuaciones, copias de respaldo y preferencias permanecen en tu equipo.
- **Conexiones externas:** Zoku solo realiza peticiones salientes a la **API GraphQL de AniList** (metadatos, temporadas y emisiones), a **Nyaa RSS** (cuando consultas o actualizas feeds en *Torrents*) y a la **API de GitHub Releases** (`api.github.com/repos/Zorieldev/zoku/releases/latest` para el aviso opcional de nuevas versiones), además de comunicación local IPC/HTTP hacia tu propio proceso **MPV** o **MPC** durante la reproducción y Named Pipe IPC local hacia tu cliente de escritorio **Discord** cuando Rich Presence está activado.
- **Cero telemetría:** Sin analíticas de terceros ni rastreo; puedes exportar tu lista cuando quieras desde **Configuración → Datos → Exportar lista XML**.

---

## Reportar errores y sugerencias

Zoku es un proyecto personal desarrollado y mantenido de forma independiente por **Zorieldev** (no se espera gestión de pull requests externos). Si encuentras algún fallo o quieres proponer una mejora, puedes abrir un [Issue en GitHub](https://github.com/Zorieldev/zoku/issues).

---

## Enlaces

- **GitHub:** https://github.com/Zorieldev/zoku
- **Releases:** https://github.com/Zorieldev/zoku/releases
- **X (Twitter):** https://x.com/zorieldev

---

## Licencia

Copyright © 2026 Zorieldev

El código fuente está licenciado bajo **GNU General Public License v3.0 (GPL-3.0)** — ver [LICENSE](./LICENSE).

**Aviso de Marca e Identidad:** El nombre **Zoku**, su logotipo y su identidad visual pertenecen a **Zorieldev** y no están cubiertos por la licencia de código GPL-3.0. Los forks y distribuciones derivadas deben utilizar un nombre e icono distintos.
