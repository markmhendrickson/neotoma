# Connect Claude Desktop to Neotoma

Connect Claude Desktop to an existing remote Neotoma record using the app's custom connector settings.

Applies to main. The remote path follows Neotoma's MCP OAuth implementation and Anthropic's connector instructions checked on December 17, 2026; it has not been tested in an installed Claude Desktop app.

## Before connecting

You need the HTTPS URL of a Neotoma instance that is already running and configured for your account. Ask the person who operates it for its **MCP URL**, ending in `/mcp`, for example `https://memory.example.com/mcp`. Use only a server you trust. Claude's remote connector reaches the server from Anthropic's cloud, so a localhost URL, a private network URL, or a URL on a nonstandard port will not work. Connecting does not install or start Neotoma or create an account on that instance.

For a Team or Enterprise Claude plan, an organization owner may need to add the connector first. Anthropic documents this and the current plan limits in its [remote connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## Connect in Claude Desktop

1. Open Claude Desktop and go to **Customize → Connectors**. Select **Add → Custom → Web**. If your app shows **Add custom connector** instead, choose that.
2. Name the connector **Neotoma** and paste the MCP URL you were given, including `/mcp`. Select **Continue**.
3. Check that the sign-in method is **OAuth**. For the OAuth client, choose **Automatic registration (DCR)**. Neotoma advertises a dynamic registration endpoint; this path does not require you to create an OAuth client or copy a secret.
4. Select **Add**, then **Connect** or **Sign in now** for Neotoma. Complete the browser sign-in and approval prompts for your Neotoma instance, then return to Claude Desktop. Do not enter a password or key into the chat.
5. In a new chat, open the **+ → Connectors** menu and turn on **Neotoma** for that conversation. Ask: “Use Neotoma's `get_authenticated_user` tool. Am I connected to an authenticated Neotoma account?” Continue only if the tool returns `authenticated: true` and a user ID. A generic Claude reply without a Neotoma tool call is not a connection check.
6. To check that memory actually works, tell Claude: “With my approval, remember this test fact in Neotoma: my test color is indigo.” Confirm that it used the Neotoma `store` tool. Open **another new chat**, enable the Neotoma connector there, and ask: “What test color did I ask you to remember in Neotoma? Retrieve it from Neotoma.” The answer should be **indigo** and identify a Neotoma retrieval tool call. Remove the test fact later if you do not want to keep it.

If the connector cannot reach the server, confirm the URL with its operator and that it is reachable on public HTTPS port 443. If sign-in does not complete, use Claude's connector **Connect** action again and report the error to the instance operator; do not switch to a terminal or assume a successful browser page means the MCP session is authenticated. If a chat cannot call the tool, check that Neotoma is enabled for that chat.

## Local alternative for an existing Neotoma installation

The local stdio path is for people who already manage Neotoma on the same computer. It requires a terminal and a Claude Desktop restart, so it is not part of the in-app path above. After installing and initializing Neotoma using the [human installation guide](https://neotoma.io/install/), run `neotoma setup --tool claude-desktop --install-scope user`. The user scope matters: the default project setup path can target `.cursor/mcp.json` instead of Claude Desktop. Inspect the resulting Desktop configuration and verify a known record after restarting the app.

## Sources

- [Anthropic: Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [Anthropic: Use connectors to extend Claude's capabilities](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)
- Neotoma implementation: `src/actions.ts` OAuth discovery and registration routes; `src/services/mcp_oauth.ts` redirect validation; `src/server.ts` authenticated MCP tool handling.
