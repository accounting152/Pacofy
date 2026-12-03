# Pacofy

Tu música en el iPhone, como Spotify, pero con tus propias canciones.

- **index.html, app.js…** (carpeta principal): la app que se instala en el iPhone. Las canciones se guardan dentro del iPhone y funcionan sin internet.
- **server/**: el convertidor de YouTube a mp3, que funciona en tu PC con Windows.

## 1. Instalar la app en el iPhone

1. Abre en **Safari** la dirección de Pacofy: `https://accounting152.github.io/Pacofy/`
2. Pulsa el botón **Compartir** (el cuadrado con la flecha) y luego **Añadir a pantalla de inicio**.
3. Abre Pacofy desde el icono nuevo, siempre desde ahí. Así iOS no borra tus canciones.

> Importante: las canciones se quedan guardadas en esa dirección. Si algún día cambia la dirección, habría que importarlas otra vez.

### Importar desde Archivos o TDownloader
Pestaña **Añadir** › **Elegir archivos** › **Explorar** › **En mi iPhone**. Entra en la carpeta que quieras (por ejemplo **TDownloader**), toca **Seleccionar**, marca varias y pulsa **Abrir**.

- Si el mp3 tiene título, artista y carátula, se usan. Si no, se sacan del nombre del archivo ("Artista - Canción").
- Los vídeos se pueden importar y se escucha su sonido. Pero ocupan más que un mp3.

### Importar desde la carpeta compartida del PC
En la app **Archivos** del iPhone: **⋯ › Conectarse al servidor** › escribe `smb://192.168.1.36` › usuario y contraseña de Windows.
La carpeta **iPhone** aparecerá en Archivos (en **Compartido**). Desde Pacofy, **Elegir vídeos** o **Elegir canciones** › **Explorar** › esa carpeta.
Solo funciona con el iPhone en el wifi de casa.

### Letras
En el reproductor pulsa **Letra**. Se busca en LRCLIB (gratis) y, si existe, va **sincronizada**: la línea que suena se ilumina y puedes tocar una línea para saltar ahí.
Se busca por internet la primera vez y luego queda guardada. Si no la encuentra, corrige título o artista con **Editar** y pulsa **Buscar otra vez**.

### En el coche (CarPlay / Bluetooth)
El coche muestra el **título, artista y carátula** que le manda Pacofy. Para que salgan bien, corrígelos con **Editar**.
El coche **no** muestra letras: eso lo hace solo Pacofy en el iPhone.

### Clasificar y hacer listas
- Botón **⋯** de cada canción: editar título, artista, álbum y género, marcar favorita, añadir a una lista, sonar a continuación…
- Pestaña **Listas**: crear listas, añadir canciones, ordenarlas, reproducir en aleatorio.
- En **Biblioteca** puedes ver por artistas, álbumes, géneros, favoritas o recientes, y buscar.

## 2. Preparar el PC para convertir de YouTube (solo una vez)

1. Descarga Pacofy en el PC: entra en https://github.com/accounting152/Pacofy, pulsa **Code › Download ZIP** y descomprímelo (por ejemplo en Documentos).
2. Instala **Python**: abre "Símbolo del sistema" y escribe `winget install Python.Python.3.12`
3. Doble clic en **server/iniciar.bat**. La primera vez instala ffmpeg; si te lo pide, ciérralo y vuelve a abrirlo.
   Cuando veas "Pacofy - servidor del PC", ya funciona. Deja esa ventana abierta mientras conviertes.
4. Para que el iPhone llegue al PC de forma segura (también fuera de casa), instala **Tailscale** (gratis):
   - En el PC: https://tailscale.com/download/windows, inicia sesión.
   - En el iPhone: app **Tailscale** de la App Store, con la misma cuenta, y actívala.
   - En el PC, en "Símbolo del sistema": `tailscale serve --bg 8765`
     (la primera vez te puede pedir que actives HTTPS en una página web: acepta).
   - Te mostrará una dirección tipo `https://gt2-pro.algo.ts.net`. Cópiala.
5. En Pacofy (iPhone) › **Ajustes** › pega esa dirección › **Guardar y probar**. Debe salir "¡Conectado con tu PC!".

### Usarlo
Pestaña **Añadir** › **Desde YouTube**: pega enlaces o escribe canciones, una por línea:

```
https://youtu.be/xxxxxxxx
Estopa - La raja de tu falda
Melendi - Caminando por la vida
```

Elige la lista, pulsa **Buscar y convertir**, y en un rato aparecen en tu biblioteca y en la lista.
Cada mp3 lleva dentro título, artista, álbum, carátula cuadrada y la letra (normal y sincronizada) si existe, así que también se ven bien si los pasas a un USB para el coche.
Los mp3 se hacen a 160 kbps (unos 3–4 MB por canción) y el PC los borra al día siguiente.

### Sugerencias y Parámetros (con IA)
En **Añadir › Desde YouTube** hay dos botones:
- **✨ Sugerencias**: mira tu música y te propone 10 canciones nuevas.
- **🎯 Parámetros**: le pides algo (escrito o con 🎤), por ejemplo *"10 canciones pop de los 90 que fueron número 1 en Los 40"*.
Marcas las que quieras y se convierten a mp3 solas.

Usan la IA de Claude, que se paga por uso (céntimos por petición). Para activarlo, una sola vez:
1. Entra en https://console.anthropic.com y crea una cuenta.
2. En **Billing**, añade saldo (con 5 € hay para mucho tiempo).
3. En **API Keys**, pulsa **Create Key** y copia la clave (empieza por `sk-ant-`).
4. En el PC, doble clic en **server/poner_clave_claude.bat**, pega la clave y pulsa Enter.
5. Cierra la ventana del servidor y abre **iniciar.bat** otra vez. Debe poner "Sugerencias con IA: OK".

### Micrófono
El botón 🎤 dicta el nombre de la canción. Si el iPhone no lo permite dentro de la app, toca el recuadro y usa el 🎤 del teclado.

### Si YouTube deja de funcionar
Cierra la ventana del servidor y vuelve a abrir **iniciar.bat**: se actualiza solo.

---
Aviso: descargar de YouTube va contra sus condiciones de uso. Esto es solo para uso personal.
