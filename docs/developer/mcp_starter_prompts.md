# Starter prompts after you connect

A working connection is not yet a useful one. Paste these prompts into your agent after the setup guide's verification step. They cover four kinds of first use: looking something up, following a relationship, saving something new, and keeping a summary in scope.

Placeholders in angle brackets stand for names from your own data. Replace them, or start with the first prompt and let the agent fill them in.

## Start here: prompts from your own data

```
Look at what you have stored for me in Neotoma: the entity types and how many of each, and a few recent entities. Then suggest four starter prompts that use real names from my data: one lookup, one relationship question, one thing to save, and one scoped summary. Do not invent names. Count my data as empty when it holds no domain entities: ignore conversation bookkeeping types such as conversation, conversation_message, agent_message and conversation_turn, and any other type that only records chat turns. If my data is empty, say so and give the four prompts with placeholders.
```

To explore your graph, the agent uses existing read tools (`get_entity_type_counts`, `retrieve_entities`, `list_relationships`). The exploration itself makes no domain-data write: it creates or changes none of your contacts, companies, projects or other domain entities.

The agent still persists the conversation as usual. The turn lifecycle in [MCP interaction instructions](mcp/instructions.md) requires it to store the `conversation` and its `conversation_message` turns, and that applies to this prompt like any other.

## Lookup

```
What do we know about <a company or person you work with>?
```

## Relationship

A flat note store cannot answer this. Neotoma can, because it keeps typed links between entities.

```
Who do we know at <a company>, and how is each person connected to it?
```

## Save something new

```
Save this contact: <name>, <role> at <company>. We met at <event> on <date>.
```

Then ask the agent to look the contact up again. That confirms the write landed.

## Keep it in scope

```
Summarize these meeting notes, but store only the decisions and follow-ups that relate to <project>. Leave out everything else.
```

This one shows that you decide what is stored. The agent should keep the summary to the scope you named.

## Empty instance

An instance counts as empty when it holds no domain entities. Conversation bookkeeping does not count: `conversation`, `conversation_message`, `agent_message`, `conversation_turn`, and any other entity type that only records chat turns. A newly connected instance already holds these after the first exchange, because the agent persists each turn. The starter prompt therefore checks the entity-type counts with those types left out. When nothing else remains, the agent reports the instance as empty and gives the four prompts with placeholders.

On an empty instance, the lookup and relationship prompts return nothing. Start with "Save something new", then run the lookup on the contact you just saved.
