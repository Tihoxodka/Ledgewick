# Packs

The code knows roles, everything that differs between people is a pack: the language, the character, what the drawing models read.

```
languages/<id>/
  notes.yaml          short texts the server gives the model, says itself or shows on the memory page
  words.yaml          patterns: what the words of the person mean
  events.yaml         how each event is told to the character
  prompts/*.txt       long texts for the model
  character.yaml      what the window of the first start offers: ready characters, the manner of talking
  public.txt          names that are not private, for the filter before the search
  app.json            everything of the app: menus, questions, errors, words that start gestures
  linux.json          what these texts say on Linux: they are written for a Mac
  InfoPlist.strings   why the app asks for a permission, shown by macOS
characters/default/   the character everybody starts with, neither a woman nor a man; its first lines say how to make another
pictures/             what the drawing models read
```

A `{name}` in a text is a value from the code. `{she|he|it}` is one of the forms, by the gender of the character; without the third
one a neutral character takes the second.

Texts here are for everybody. What belongs to one person (the character, the town, names to hide, the authorities and shops of their
country) is in `server/private/`, see [server/README.md](../server/README.md), and git ignores it. The rules of a language, numbers,
dates, cases and private data, are code: `server/companion/languages/<id>/`.
