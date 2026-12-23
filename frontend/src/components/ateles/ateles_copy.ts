/**
 * Copy for the /ateles page. Final text approved as v4 (product voice, no first person).
 * Every aim is framed as a design aim; the "where it stands" list states current limits.
 */

export const ATELES_ESSAY_URL = "https://markmhendrickson.com/posts/who-said-the-agent-could";
export const ATELES_REPO_URL = "https://github.com/markmhendrickson/ateles";
export const NEOTOMA_URL = "https://neotoma.io/";

export const ATELES_HERO = {
  kicker: "Work and authority",
  headline: "Who allowed the agent to act?",
  lede: "Ateles is designed as the operating system for agentic organizations. It is built on Neotoma, the system of record for AI agents, to keep agent work, rules, and permissions in records outside the prompt.",
  essayLabel: "Read the essay",
  repoLabel: "Explore the repository",
} as const;

export type AtelesAim = {
  id: string;
  kicker: string;
  heading: string;
  body: string;
  image: string;
  alt: string;
};

export const ATELES_AIMS: readonly AtelesAim[] = [
  {
    id: "work-arrives",
    kicker: "01 · Design aim",
    heading: "Work arrives from anywhere",
    body: "Ateles is designed so that work arriving through different channels becomes a task handled by the same machinery. Handling a code merge and a blog post this way is part of the design still being built.",
    image: "aim1_work_arrives",
    alt: "An envelope, a chat note, a calendar card, and a torn sheet feed one funnel that produces identical task cards.",
  },
  {
    id: "authority",
    kicker: "02 · Design aim",
    heading: "Authority comes before action",
    body: "The aim is for an agent to act only within authority recorded before it acts. A grant can say what an agent may do. Grants are checked at some entry points today, not before every action.",
    image: "aim2_authority",
    alt: "A blue-grey card with a sealed permission slip works inside a marked area, while a card outside it stays untouched.",
  },
  {
    id: "one-record",
    kicker: "03 · Design aim",
    heading: "One record for people and agents",
    body: "The design gives the operator and the agents one record to read and write. Work, job descriptions, and standing rules are kept in Neotoma. When the operator corrects an agent, the correction can be saved as a rule for later sessions to load.",
    image: "aim3_one_record",
    alt: "A cream card and a blue-grey card are both threaded to the same box of folders.",
  },
  {
    id: "decision",
    kicker: "04 · Design aim",
    heading: "Consequential work stops for a decision",
    body: "The aim is for safe work to proceed unattended and consequential work to stop at a decision the operator owns. A held task waits for that decision. Waiting does not become approval.",
    image: "aim4_decision",
    alt: "Task cards move along a track, and one card is set aside onto a board with an empty checkbox.",
  },
  {
    id: "declaration",
    kicker: "05 · Design aim",
    heading: "Declare a capability without adding code",
    body: "The aim is to add a capability through a declaration, without writing new code. This is a design aim for Ateles, not a description of how it works now.",
    image: "aim5_declaration",
    alt: "A new card with a sage tab slides into the last slot of a card rack, with a blank form beside it.",
  },
];

export const ATELES_STANDS = {
  heading: "Where it stands today",
  items: [
    "Ateles is a reference implementation with a single operator today.",
    "The dispatcher checks each task by its declared kind of action before handing it to an agent, and high-stakes work stops.",
    "Work marked for the operator and work with an unrecognized action type never run unattended.",
    "Grants are checked at some entry points today, not before every action, and not every write is signed by the agent that made it.",
    "The dispatcher still has hard-coded lists, so adding a capability through a declaration alone is not yet how the code works.",
    "It is a reference architecture to fork and adapt, not a package you install.",
  ],
} as const;

export const ATELES_CLOSING = {
  heading: "Read the design and code",
} as const;
