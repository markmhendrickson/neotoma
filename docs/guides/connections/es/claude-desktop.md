# Conectar Claude Desktop con Neotoma

Conecta Claude Desktop con una instancia remota de Neotoma desde los ajustes de conectores de la aplicación.

Se aplica a main. La vía remota se basa en la implementación OAuth MCP de Neotoma y la documentación de Anthropic consultada el 17 de diciembre de 2026; no se ha probado en una instalación real de Claude Desktop.

## Antes de conectar

Necesitas la URL HTTPS `/mcp` de una instancia de Neotoma ya operativa y configurada para tu cuenta, por ejemplo `https://memory.example.com/mcp`. Pídesela a la persona que administra la instancia. El conector remoto de Claude se comunica desde la nube de Anthropic: una URL local, privada o con un puerto distinto del 443 no sirve. La conexión no instala ni inicia Neotoma.

En planes Team y Enterprise, puede que un administrador de la organización tenga que añadir el conector primero. Consulta los [requisitos actuales de Anthropic](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## Conectar desde Claude Desktop

1. Abre Claude Desktop y entra en **Customize → Connectors**. Selecciona **Add → Custom → Web** o **Add custom connector**, según la versión de la interfaz.
2. Ponle el nombre **Neotoma** y pega la URL HTTPS completa, incluido `/mcp`. Selecciona **Continue**.
3. Comprueba que el método de acceso es **OAuth** y elige **Automatic registration (DCR)** como cliente OAuth. Neotoma publica un endpoint de registro dinámico.
4. Selecciona **Add** y luego **Connect** o **Sign in now**. Completa el inicio de sesión y la aprobación en el navegador; vuelve a Claude Desktop. No escribas contraseñas ni claves en el chat.
5. Abre un chat nuevo, activa **Neotoma** en **+ → Connectors** y pide: «Usa la herramienta `get_authenticated_user` de Neotoma. ¿Tengo una conexión autenticada?». Continúa solo si la herramienta devuelve `authenticated: true` y un ID de usuario. Una respuesta sin llamada a la herramienta no verifica la conexión.
6. Di: «Con mi aprobación, recuerda en Neotoma este dato de prueba: mi color de prueba es índigo». Comprueba que Claude usó `store`. Abre **otro chat nuevo**, activa Neotoma y pregunta: «¿Qué color de prueba te pedí recordar en Neotoma? Recupéralo de Neotoma». La respuesta debe ser **índigo** y proceder de una herramienta de consulta de Neotoma. Borra luego el dato si no quieres conservarlo.

Si falla la conexión, confirma la URL y la disponibilidad pública por HTTPS con quien administra la instancia. Si falla el inicio de sesión, vuelve a usar **Connect** y comunica el error; una página de navegador correcta no demuestra que la sesión MCP esté autenticada.

## Alternativa local

Quien ya administra Neotoma en este ordenador puede seguir la vía stdio local. Requiere una terminal y reiniciar Claude Desktop; no forma parte de los pasos anteriores. Tras instalar e inicializar Neotoma según la [guía de instalación para personas](https://neotoma.io/es/install/), ejecuta `neotoma setup --tool claude-desktop --install-scope user`. El ámbito de usuario evita que la configuración predeterminada del proyecto apunte a `.cursor/mcp.json`. Comprueba después la configuración de Desktop y consulta un registro conocido.

## Fuentes

- [Anthropic: Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [Anthropic: Use connectors to extend Claude's capabilities](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)
