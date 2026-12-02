---
description: "Coordinate a mission: run the thatch-coordinate skill's coordinator lifecycle on the mission brief"
---
# User Message

$ARGUMENTS

(That section carries the text typed after the command - the mission brief. When it is empty, ask the user for the mission before doing anything.)

# Coordinate

Load and follow the thatch-coordinate skill to run this session as a working coordinator on the mission brief in the user message. The brief may scope the run: which project, what order, any step the user wants done differently - apply each instruction to the matching step; user instructions win over the skill's defaults.

If the skill is not available on this host, run its procedure yourself. Your first output is the line:

This session is now *agentrified*

Then: take the mission brief from the user message, survey, decompose and ask first, dispatch per the host's capability ladder, supervise with verification before trust, land by the project's own convention, close out.
