/**
 * What a plan means, worked out from its calls and what they answer, and never from its view (#2866): a view that is
 * wrong and lands as it shows would else pass. Each rule here is one the tool descriptions or docs/CHANGE_MODELING.md state. What those don't
 * settle is said (`questions`) and not judged (`unknown`).
 */
import { EVERYONE, PREFIX, type Held, type Notes, type Places } from "./moving-elements.js";

type Field = "at" | "name" | "description" | "documentation";
type Element = Record<Field, string>;
/** What is there: each element, and the note of each link by the elements at its ends. One made again is another ("thing+"). */
export interface State {
  elements: Record<string, Element>;
  links: Record<string, string>;
}
interface ElementEdit {
  gone?: boolean;
  made?: Element;
  /** Each field's value under the plan and the plan's, and where the base had the element when it was set. */
  set: Partial<Record<Field, { found: string; to: string; by?: string }>>;
  was?: Element;
  /** The links it had under the plan when the plan deleted it. */
  had?: string[];
  /** What was under the plan when it made this. */
  beside?: string[];
  /** Half of its rename is unstaged, and the answer says so: it is at its old id too. */
  half?: boolean;
  /** Where it is at two ids: what was changed at the one the base has it at. */
  old?: ElementEdit["set"];
}
/** The elements a call's ids name, as the person making it sees them. */
export type Seen = Record<string, string>;

const FIELDS: Field[] = ["at", "name", "description", "documentation"];
const nameOf = (key: string) => key.replace("+", "");
const isMoving = (end: string) => EVERYONE.includes(nameOf(end));
const ends = (link: string) => [link.split(" ")[0], link.split(" ")[2]];
const between = (link: string, called: (end: string) => string) => link.split(" ").map((part, n) => (n === 1 ? part : called(part))).join(" ");

export function stateOf(places: Places, notes: Notes): State {
  const elements: State["elements"] = {};
  for (const [at, { who, name, description, documentation }] of Object.entries(places) as Array<[string, Held]>) elements[elements[who] ? `${who}+` : who] = { at, name, description, documentation };
  return { elements, links: Object.fromEntries([...notes].filter(([link]) => !link.includes("gone:")).map(([link, rows]) => [link, rows[0]])) };
}

export class Meant {
  private readonly elements = new Map<string, ElementEdit>();
  /** Deletes that stay staged at the id of an element that the base moved and the plan changed there since. */
  private readonly deletesLeft = new Map<string, { at: string; had?: string[] }>();
  private readonly links = new Map<string, { found: string | null; to: string | null; made: Record<string, Element> }>();
  /** What was settled for #2866 and used: links that follow an element made again. */
  readonly settled: string[] = [];
  /** What is not judged: elements, with their links, and links. */
  readonly unknown = new Set<string>();
  readonly questions: string[] = [];
  constructor(public under: State) {
    this.ask(under);
  }

  /** Two of one name in what is under the plan can't be told apart. */
  private ask(under: State): void {
    for (const key of Object.keys(under.elements)) if (key.endsWith("+") && !this.unknown.has(nameOf(key))) this.question("the base has two of one name", key);
  }
  private question(what: string, ...keys: string[]): void {
    const left = [...new Set(keys.map((key) => between(key, nameOf)))];
    this.questions.push(`${what}: ${left.filter((key) => !key.includes(" ")).join(",")}|${left.filter((key) => key.includes(" ")).join(",")}`);
    for (const key of left) this.unknown.add(key);
  }

  onto(under: State): void {
    this.under = under;
    this.ask(under);
  }

  private edit(key: string): ElementEdit {
    if (!this.elements.has(key)) this.elements.set(key, { set: {}, was: this.under.elements[key] });
    return this.elements.get(key)!;
  }

  /** The state the plan leaves on what is under it now; what has to be refused; and the fields both sides changed. */
  state(): State & { refuse: Map<string, string>; both: Map<string, string[]>; stagedAs: Map<string, string> } {
    const { under } = this;
    const [elements, refuse, both, alias]: [State["elements"], Map<string, string>, Map<string, string[]>, Map<string, string>] = [{}, new Map(), new Map(), new Map()];
    /** "An element the base deleted and made again under the same name counts as the same one." */
    const successor = (at: string, name: string, key: string) => Object.keys(under.elements).find((other) => other !== key && under.elements[other].at === at && under.elements[other].name === name && !this.elements.has(other));
    for (const [key, { gone, made, set, was, beside }] of this.elements) {
      if (made && !under.elements[key]) {
        // "Adds of elements the base has are skipped", also where the plan has edited the base's since. Not where it has moved that one away.
        const there = successor(made.at, made.name, key) ?? Object.keys(under.elements).find((other) => nameOf(other) !== nameOf(key) && under.elements[other].at === made.at && under.elements[other].name === made.name && this.elements.get(other)?.gone === undefined && !this.elements.get(other)?.set.at);
        // One the base had already and moved there is no copy of it but another element.
        if (there && beside?.includes(there)) refuse.set(key, "added by the plan where the base has since moved another of that name").set(there, "~");
        if (there && !beside?.includes(there)) alias.set(key, there);
        else elements[key] = { ...made };
      } else if (!under.elements[key] && !gone && Object.keys(set).length > 0) {
        const there = was && successor(was.at, was.name, key);
        if (there) {
          alias.set(key, there);
          elements[there] = { ...under.elements[there], ...Object.fromEntries(Object.entries(set).map(([field, { to }]) => [field, to])) };
        } else refuse.set(key, "edited or renamed by the plan, and the base has deleted it");
      }
    }
    for (const [key, now] of Object.entries(under.elements)) {
      const edit = this.elements.get(key);
      if (edit?.set.at && edit.set.at.to !== now.at && (edit.half || edit.old)) refuse.set(key, "left at two ids by the plan");
      if (edit?.gone) continue;
      const left = { ...(elements[key] ?? now) };
      for (const field of FIELDS) {
        const set = edit?.set[field];
        if (!set || now[field] === set.to) continue;
        if (now[field] === set.found) left[field] = set.to;
        else if (field === "at") refuse.set(key, "moved by the plan, and the base has moved it elsewhere");
        else {
          both.set(key, [...(both.get(key) ?? []), field]);
          left[field] = now[field];
        }
      }
      elements[key] = left;
    }
    const called = (end: string) => alias.get(end) ?? end;
    /** "It follows the element once that is made again under its id and name": not one that was there beside it, renamed since. */
    const standsFor = (end: string, made: Record<string, Element>) => {
      const was = made[end];
      const other = was && !elements[called(end)] && !this.elements.get(end)?.gone ? Object.keys(elements).find((key) => !(key in made) && elements[key].at === was.at && elements[key].name === was.name) : undefined;
      if (other) this.settled.push(`${end} made again as ${other}`);
      return other ?? called(end);
    };
    const links: State["links"] = { ...under.links };
    /** The edit each link's state comes from, where it was staged on an element another stands for now. */
    const stagedAs = new Map<string, string>();
    // The plan's on an element that is gone come after those on the one that stands for it, which the base had.
    const knownAs = new Map([...this.links].map(([link, { made }]) => [link, between(link, (end) => standsFor(end, made))]));
    for (const [link, { found, to }] of [...this.links].sort(([one], [other]) => Number(knownAs.get(one) !== one) - Number(knownAs.get(other) !== other))) {
      const known = knownAs.get(link)!;
      if (known !== link) stagedAs.set(known, link);
      const now = under.links[known] ?? null;
      if (now === to) {
        // Kept away as the base's own, and made by the plan on the one that is gone: made last, it is there.
        if (known !== link && to !== null) links[known] = to;
        continue;
      }
      // The base's own removal of one that is made again came with its element's.
      if (now === found || (known !== link && now === null)) {
        if (to === null) delete links[known];
        else links[known] = to;
        // "The plan makes or changes a link of an element that is gone."
        if (to !== null) for (const end of ends(known)) if (isMoving(end) && !elements[end] && !this.elements.get(end)?.gone) refuse.set(link, "a link of an element the base has deleted");
      } else if (found === null && to !== null && now !== null) continue; // "A link both sides add stays as the base has it."
      else if (ends(known).every((end) => !isMoving(end) || elements[end])) refuse.set(link, "a link both changed");
      else if (to !== null) refuse.set(link, "a link of an element the base has deleted");
    }
    for (const link of Object.keys(links)) if (ends(link).some((end) => isMoving(end) && !elements[end])) delete links[link];
    return { elements, links, refuse, both, stagedAs };
  }

  /** A call that was answered. `seen` is what each id named to the one who made it. */
  heard(name: string, args: Record<string, any>, seen: Seen): void {
    const now = this.state();
    /** The element meant: where two have one name, the one the plan has at the id. */
    const who = (id: string): string => {
      const shown = seen[id];
      if (!shown || !isMoving(shown)) return shown ?? id;
      const at = Object.keys(now.elements).find((key) => now.elements[key].at === id && nameOf(key) === shown);
      // Its own add, which the base has a copy of.
      return at ?? [...this.elements].find(([key, { made }]) => made?.at === id && nameOf(key) === shown)?.[0] ?? shown;
    };
    /** The elements at a link's ends as they are now, which a link staged now is made on. */
    const made = Object.fromEntries(Object.entries(now.elements).map(([key, element]) => [key, { ...element }]));
    // "Where an element is shown at two ids, a call is on the one at the id it names, and leaves the other as it is."
    const isTwice = (id: string | undefined) => !!id && isMoving(seen[id] ?? "") && !now.elements[`${seen[id]}+`] && Object.keys(seen).filter((other) => other.startsWith(PREFIX) && seen[other] === seen[id]).length > 1;
    if (isTwice(args.source) || isTwice(args.target)) this.question("a link of an element shown at two ids", `${who(args.source)} ${args.predicate} ${who(args.target)}`);
    if (isTwice(args.id) && this.onOneOfTwo(name, args, who(args.id))) return;
    if (name === "changeset_unstage") return args.elementId ? this.unstage(args.elementId, args.keepRelationships === true, args.notes ?? []) : this.unstageFrom(who(args.source));
    if (name === "model_add") {
      const key = args.key as string;
      this.elements.set(this.under.elements[key] || this.elements.has(key) ? `${key}+` : key, { made: { at: PREFIX + args.name, name: args.name, description: args.description, documentation: args.attributes.documentation }, set: {}, beside: Object.keys(this.under.elements) });
    } else if (name === "relationship_add") {
      const link = `${who(args.source)} ${args.predicate} ${who(args.target)}`;
      // "duplicate: nothing staged", also of an element shown though the plan deletes it, as the base has moved it since. One removed on purpose is restored.
      if (link in now.links || (link in this.under.links && this.links.get(link)?.to !== null && ends(link).some((end) => this.elements.get(end)?.gone))) return;
      const found = this.under.links[link] ?? null;
      // Without properties named a link that was removed is restored, with those the base has; also of an element made again, whose links follow it.
      const to = args.properties?.note ?? this.under.links[between(link, nameOf)] ?? "";
      if (to === found) this.links.delete(link);
      else this.links.set(link, { found, to, made: this.links.get(link)?.made ?? made });
    } else if (name === "relationship_delete") {
      const link = `${who(args.source)} ${args.predicate} ${who(args.target)}`;
      this.links.delete(now.stagedAs.get(link) ?? "");
      const found = this.under.links[link] ?? null;
      if (found === null) this.links.delete(link);
      else this.links.set(link, { found, to: null, made: this.links.get(link)?.made ?? made });
    } else if (name === "model_delete") {
      const key = who(args.id);
      if (this.elements.get(key)?.made && !this.under.elements[key]) return this.takeBack(key, false);
      // Settled for #2866: at an id the base has used since, the plan's own element there is taken back, and the answer says so.
      if (args.unstagedAdd) return this.question("a delete answered unstagedAdd, of an element the plan did not make", key, ...this.touched(args.id));
      // The delete is at the id it has now.
      Object.assign(this.edit(key), { gone: true, set: {}, was: this.under.elements[key] ?? this.elements.get(key)?.was, had: Object.keys(this.under.links) });
      // "Takes the plan's own adds and changes of its links off the plan. A removal made on purpose stays."
      const of = new Set([...now.stagedAs].filter(([known]) => ends(known).includes(key)).map(([, link]) => link));
      for (const [link, { to }] of this.links) if (to !== null && (ends(link).includes(key) || of.has(link))) this.links.delete(link);
    } else if (name === "model_update") {
      const key = who(args.id);
      const fields: Partial<Element> = { ...(args.newId ? { at: args.newId } : {}), ...(args.name ? { name: args.name } : {}), ...(args.description ? { description: args.description } : {}), ...(args.attributePatch ?? {}) };
      const edit = this.edit(key);
      const there = this.under.elements[key];
      if (edit.made && !there) Object.assign(edit.made, fields);
      else if (there) {
        // Shown though the plan deletes it: the base has moved it since. The call is on the one there.
        if (edit.gone) {
          // The delete stays staged at the id it was made at.
          if (edit.was) this.deletesLeft.set(key, { at: edit.was.at, had: edit.had });
          Object.assign(edit, { gone: false, set: {}, was: there });
        }
        // Moved from the id the base has it at now, the rename is whole again.
        if (args.newId && args.id === there.at) [edit.half, edit.old] = [undefined, undefined];
        for (const [field, to] of Object.entries(fields) as Array<[Field, string]>) {
          if (there[field] === to) delete edit.set[field];
          else {
            // "A field both changed": the plan had set it, and the base to the same since. Set again, both still have.
            // And "the fields the plan changed (from its `before` to its `after`)": one first set after the base edited it is
            // changed from what the plan found when it first edited the element, if it isn't set back to that.
            // A move is no field: where both moved it to one id, moving on is from there.
            const [set, first] = [edit.set[field], Object.keys(edit.set).length > 0 ? edit.was?.[field] : undefined];
            const found = field === "at" ? undefined : set ? (set.to === there[field] ? set.found : undefined) : first !== to ? first : undefined;
            edit.set[field] = { found: found ?? there[field], to, by: there.at };
          }
        }
        if (Object.keys(edit.set).length === 0) this.elements.delete(key);
      } else this.elements.delete(key);
    }
  }

  /** A call on an element that is at two ids: where the base has it, and where the plan moves it. False where the calls don't say it is. */
  private onOneOfTwo(name: string, args: Record<string, any>, key: string): boolean {
    const [edit, there] = [this.elements.get(key), this.under.elements[key]];
    if (!edit?.set.at || !there || edit.set.at.to === there.at || args.unstagedAdd) {
      this.question("a call on an element shown at two ids, which the calls didn't leave there", key);
      return true;
    }
    const isMoved = edit.set.at.to === args.id;
    if (name === "model_delete") {
      // Which of the two a link was staged on is not followed.
      for (const [link, { to }] of this.links) if (to !== null && ends(link).includes(key)) this.question("a link of an element shown at two ids", link);
      if (!isMoved) {
        // Taken from there, the rename is whole again.
        edit.set.at.found = there.at;
        delete edit.half;
        delete edit.old;
      } else if (edit.old) this.elements.set(key, { set: edit.old, was: edit.was });
      else this.elements.delete(key);
      return true;
    }
    if (isMoved) return false;
    edit.old ??= {};
    const fields = { ...(args.newId ? { at: args.newId } : {}), ...(args.name ? { name: args.name } : {}), ...(args.description ? { description: args.description } : {}), ...(args.attributePatch ?? {}) };
    for (const [field, to] of Object.entries(fields) as Array<[Field, string]>) edit.old[field] = { found: there[field], to };
    return true;
  }

  /** "Unstaging an element takes back its own changes, and the links of an element the plan itself adds." */
  private takeBack(key: string, keepsLinks: boolean): void {
    const { made, gone, had } = this.elements.get(key)!;
    this.elements.delete(key);
    if (made && !this.under.elements[key]) {
      for (const link of [...this.links.keys()]) {
        if (!ends(link).includes(key)) continue;
        const { to } = this.links.get(link)!;
        this.links.delete(link);
        // Kept, "those it makes need an element at that id": the base's, or none, which the landing refuses.
        const there = Object.keys(this.under.elements).find((other) => this.under.elements[other].at === made.at);
        const known = between(link, (end) => (end === key ? (there ?? end) : end));
        if (keepsLinks) this.links.set(known, { found: this.under.links[known] ?? null, to, made: {} });
      }
    } else if (gone && keepsLinks) {
      this.keepAway(key, had);
    }
  }

  /** "Keeps the relationship removals that came with it": its links stay away, and no removal came with one the base made since. One the plan changed itself has its own edit. */
  private keepAway(key: string, had?: string[]): void {
    for (const [link, found] of Object.entries(this.under.links)) if (ends(link).includes(key) && !this.links.has(link) && (had?.includes(link) ?? true)) this.links.set(link, { found, to: null, made: {} });
  }

  /**
   * The elements with a change at an id: the one it had when the change was made, or the one the plan moves it to. What the
   * plan moved and then deleted is only a delete at the first.
   */
  private touched(id: string): string[] {
    return [...this.elements].filter(([, { gone, set, made, was, old }]) => [was?.at, ...(gone ? [] : [set.at?.to]), made?.at, old?.at?.to].includes(id)).map(([key]) => key);
  }

  /**
   * Unstages what is at an id. Of a rename that is all of it, or the half at that id where the answer says which stays
   * (`notes`: the delete of the old id does, so the element goes). Left at two ids it is refused, and has to be if not undone.
   */
  private unstage(id: string, keepsLinks: boolean, notes: string[]): void {
    for (const [key, { at, had }] of [...this.deletesLeft].filter(([, left]) => left.at === id)) {
      this.deletesLeft.delete(key);
      if (keepsLinks) this.keepAway(key, had);
    }
    for (const key of this.touched(id)) {
      const { set, was, old } = this.elements.get(key)!;
      if (old?.at?.to === id) {
        // Of the two ids it is shown at, the one that is its old one, which the plan had moved on: with the delete there staying, it is at the other alone.
        const goes = notes.some((line) => line.includes(" stays, and landing it would remove "));
        Object.assign(this.elements.get(key)!, goes ? { half: undefined, old: undefined } : { old: undefined });
        continue;
      }
      // The other of the two: what was done to it at its old id is all that stays.
      if (old?.at && set.at?.to === id) {
        this.elements.set(key, { set: old, was });
        continue;
      }
      if (set.at && ![set.at.found, set.at.to].includes(id)) {
        // Moved by the base since it was edited here, and then by the plan: the rename is not at this id.
        for (const field of FIELDS) if (field !== "at" && set[field]?.by === id) delete set[field];
        continue;
      }
      if (keepsLinks && set.at && notes.some((line) => line.includes("(keepRelationships)"))) this.question("half of a rename unstaged with its links kept, which the answer says", key);
      const stays = set.at?.to === id && notes.some((line) => line.includes(" stays, and landing it would remove ") && [was?.name, set.name?.to].some((name) => name && line.includes(`remove "${name}"`)));
      const isLeft = !!set.at && set.at.to !== id && notes.some((line) => [`gives "${was?.name}" the id ${set.at!.to} stays, so it is no longer taken from `, `gives another element the id ${set.at!.to} stays, `].some((says) => line.includes(says)));
      if (stays) this.elements.set(key, { gone: true, set: {}, was });
      else if (isLeft) Object.assign(this.elements.get(key)!, { half: true, old: undefined });
      else this.takeBack(key, keepsLinks);
    }
  }

  private unstageFrom(source: string): void {
    for (const link of this.links.keys()) if (ends(link)[0] === source) this.links.delete(link);
  }

  /** Part of the plan has landed: what the base now has is no edit any more. */
  settle(under: State, ids: string[], keepsBase: boolean): void {
    // Asked for: a field both changed stays the base's.
    const { both } = this.state();
    if (keepsBase) for (const [key, fields] of both) if (ids.some((id) => this.touched(id).includes(key))) for (const field of fields) delete this.elements.get(key)?.set[field as Field];
    this.onto(under);
    for (const [key, { made }] of [...this.elements]) {
      // Landed in place of the one it was made beside, it is the base's element of that name now.
      const there = key.endsWith("+") && made && this.elements.get(nameOf(key))?.gone ? under.elements[nameOf(key)] : undefined;
      if (!there || under.elements[key] || FIELDS.some((field) => there[field] !== made![field])) continue;
      this.elements.delete(key);
      this.elements.delete(nameOf(key));
      for (const [link, edit] of [...this.links].filter(([link]) => ends(link).includes(key))) {
        this.links.delete(link);
        this.links.set(between(link, (end) => (end === key ? nameOf(key) : end)), edit);
      }
    }
    for (const [key, edit] of this.elements) {
      const now = under.elements[key];
      if (edit.gone && !now) this.elements.delete(key);
      else if (edit.made && now) this.elements.delete(key);
      else if (!edit.gone && !edit.made && now) {
        for (const field of FIELDS) if (edit.set[field]?.to === now[field]) delete edit.set[field];
        if (Object.keys(edit.set).length === 0) this.elements.delete(key);
      }
    }
    for (const [link, { to }] of this.links) if ((under.links[link] ?? null) === to) this.links.delete(link);
  }

  private judges(link: string): boolean {
    return !this.unknown.has(between(link, nameOf)) && !ends(link).some((end) => this.unknown.has(nameOf(end)));
  }

  /**
   * What is not as the plan means it. `landed` says how: whole, and whether the base's side was asked for where both
   * changed a field. Of a view, what the landing has to refuse is left out.
   */
  wrong(has: State, landed?: { keepsBase: boolean }): string[] {
    const { elements, links, refuse, both } = this.state();
    const wrong: string[] = [];
    const moot = new Set<string>();
    for (const [key, why] of refuse) {
      const judged = key.includes(" ") ? this.judges(key) : !this.unknown.has(nameOf(key));
      if (landed && judged && why !== "~") wrong.push(`${key} landed: ${why}`);
      moot.add(key);
    }
    if (landed && !landed.keepsBase) for (const [key, fields] of both) if (!this.unknown.has(nameOf(key))) wrong.push(`${key} landed: both changed its ${fields.join(" and ")}`);
    const all = (state: State, who: string) => [who, `${who}+`].flatMap((key) => (state.elements[key] ? [state.elements[key]] : []));
    for (const who of EVERYONE) {
      if (this.unknown.has(who) || moot.has(who) || moot.has(`${who}+`)) continue;
      const [right, is] = [all({ elements, links }, who), all(has, who)];
      if (right.length !== is.length) wrong.push(right.length > is.length ? `${who} is gone, and nothing took it away` : `${who} is there${right.length ? " twice" : ", though it was taken away"}`);
      else for (const one of right) {
        const same = right.length === 1 ? is[0] : is.find((other) => other.at === one.at);
        if (!same) wrong.push(`${who} is not at ${one.at}`);
        else for (const field of FIELDS) if (one[field] !== same[field] && !(!landed && both.get(who)?.includes(field))) wrong.push(`${who} has ${field} "${same[field]}", and the calls leave "${one[field]}"`);
      }
    }
    const named = (from: Record<string, string>) => {
      const notes = new Map<string, string[]>();
      for (const [link, note] of Object.entries(from)) notes.set(between(link, nameOf), [...(notes.get(between(link, nameOf)) ?? []), note]);
      return notes;
    };
    const [right, is] = [named(links), named(has.links)];
    for (const link of new Set([...right.keys(), ...is.keys()])) {
      if (!this.judges(link) || moot.has(link) || ends(link).some((end) => moot.has(end) || moot.has(`${end}+`))) continue;
      const [one, other] = [right.get(link) ?? [], is.get(link) ?? []];
      // Two of one name: links are read by name, so either's will do.
      if (one.length === 0 ? other.length === 0 : other.some((note) => one.includes(note))) continue;
      const says = (notes: string[]) => (notes.length ? notes.map((note) => `"${note}"`).join(" or ") : "no link");
      wrong.push(`${link} is ${says(other)}, and the calls leave ${says(one)}`);
    }
    return wrong;
  }

  /** What a landing of a part did that is neither as it was nor as the plan means it. */
  wrongPart(before: State, has: State): string[] {
    const { elements, links, refuse } = this.state();
    const wrong: string[] = [];
    for (const who of EVERYONE) {
      if (this.unknown.has(who) || [before, { elements, links }, has].some((state) => state.elements[`${who}+`]) || refuse.has(who)) continue;
      const [was, right, is] = [before, { elements, links }, has].map((state) => state.elements[who]);
      if (!!is !== !!was && !!is !== !!right) wrong.push(`part: ${who} is ${is ? "there" : "gone"}`);
      else if (is) for (const field of FIELDS) if (![was?.[field], right?.[field]].includes(is[field])) wrong.push(`part: ${who} has ${field} "${is[field]}"`);
    }
    for (const link of new Set([...Object.keys(before.links), ...Object.keys(links), ...Object.keys(has.links)])) {
      if (!this.judges(link) || refuse.has(link) || ends(link).some((end) => refuse.has(end) || (isMoving(end) && !has.elements[end]) || [before, { elements, links }, has].some((state) => state.elements[`${nameOf(end)}+`]))) continue;
      if (![before.links[link], links[link]].includes(has.links[link])) wrong.push(`part: ${link} is ${has.links[link] === undefined ? "gone" : `"${has.links[link]}"`}`);
    }
    return wrong;
  }
}
