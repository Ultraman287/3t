/** Traces for the simulator (shim/sim.c), in terms of what a person looks at. Angles are the ones that app/src/ui draws and aims with. */

/** A pixel of the centre panel, 1020 by 1080 on 34 by 36 degrees. */
function centre(x: number, y: number): string { return `${((x - 510) / 30).toFixed(2)},${((540 - y) / 30).toFixed(2)}`; }

/** The six cards: 0 to 2 on the left from the top, 3 to 5 on the right. */
export const card = (slot: number): string => `${slot < 3 ? -28 : 28},${13 - 13 * (slot % 3)}`;
/** A row of the list in the centre, counted from the top. */
export const row = (i: number): string => `0,${((447 - 141 * (i + 0.5)) / 30).toFixed(2)}`;
/** "Pair a machine", in the centre, while there is no list. */
export const BUTTON = "0,-10.5";
/** "New thread", the middle key at the foot. */
export const NEW = "0,-21.4";
/** On a sheet: the bar that sends, and the places of up to two or up to four choices above it. */
export const BAR = centre(510, 976);
export const TWO = [centre(285, 505), centre(741, 505)] as const;
export const FOUR = [centre(285, 430), centre(741, 430), centre(285, 580), centre(741, 580)] as const;
/** The two actions of a menu, which has no bar. */
export const MENU = [centre(285, 713), centre(741, 713)] as const;
/** The ways to pair, on the page behind that button. */
export const SCAN = "0,5.28";
export const TYPE = "0,-0.6";
/** The last key of the last row, "Pair" once a code was scanned. */
export const LAST = "14.1,-18.25";
/** Words under review: at the foot of the centre, also while another thread stands above them. Only a press there sends them. */
export const WORDS = "0,-14";
/** Above the centre, where nothing is. Below it are the keys, and whoever looks at those holds the list still. */
export const NOWHERE = "0,26";

type Page = "digits" | "letters" | "code";
/** What app/src/ui/entry.blood puts on each page, row by row: label, column, width in columns. */
const wide = (labels: string[]): Key[] => labels.map((label, i) => ({ label, row: Math.floor(i / 4), col: (i % 4) * 2, cols: 2 }));
const narrow = (labels: string): Key[] => [...labels].map((label, i) => ({ label, row: Math.floor(i / 8), col: i % 8, cols: 1 }));
interface Key { label: string; row: number; col: number; cols: number }
const KEYS: Record<Page, Key[]> = {
  digits: wide(["1", "2", "3", "192.168.", "4", "5", "6", "10.", "7", "8", "9", "100.", ".", "0", ":", ":3773", "Delete", "abc", "Use https", "Next"]),
  letters: [...narrow("abcdefghijklmnopqrstuvwxyz-."), ...wide(["", "", "", "", "", "", "", "", "", "", "", "", "", "", ".local", ".ts.net", "Delete", "123", "Use https", "Next"]).filter((k) => k.label)],
  code: [...narrow("23456789ABCDEFGHJKLMNPQRSTUVWXYZ"), ...wide([...Array(16).fill(""), "Delete", "Address", "Close", "Pair"]).filter((k) => k.label)],
};

function key(page: Page, label: string): string {
  const k = KEYS[page].find((x) => x.label === label);
  if (k === undefined) throw new Error(`there is no key ${label} for ${page}`);
  // The centre of the key on a panel of 1020 by 1080 pixels, 40 degrees wide, one degree below the middle.
  const x = 30 + (k.col + k.cols / 2) * 120;
  const y = 305 + (k.row + 0.5) * 150;
  return `${((x / 1020 - 0.5) * 40).toFixed(2)},${(-1 + (0.5 - y / 1080) * 40 * (1080 / 1020)).toFixed(2)}`;
}

/** A person with steady eyes. Every method adds to the trace; `at` is the time reached, in ms. */
export class Person {
  at = 0;
  #lines = [`0 gaze=${NOWHERE}`];

  wait(ms: number): this {
    this.at += ms;
    return this;
  }
  #do(what: string): this {
    this.#lines.push(`${this.at} ${what}`);
    return this;
  }
  look(where: string): this {
    return this.#do(`gaze=${where}`).wait(350);
  }
  press(button: string): this {
    return this.#do(`down=${button}`).wait(60).#do("down=").wait(90);
  }
  hold(button: string, ms: number): this {
    return this.#do(`down=${button}`).wait(ms).#do("down=").wait(90);
  }
  /** Holds the grip for as long as somebody speaks, and tells the test when by a note in timing.csv. */
  speak(note: string, ms: number): this {
    this.#do(`down=talk note=${note}`).wait(ms);
    return this.#do("down=").wait(90);
  }
  choose(where: string): this {
    return this.look(where).press("select");
  }
  /** Writes a picture. The simulator's clock stands still while it does. */
  picture(name: string): this {
    return this.#do(`shot=${name}`).wait(50);
  }
  /** Types an address of digits, then the code, and pairs. The ways to pair must be on show. */
  pair(address: string, code: string, picture?: string): this {
    this.choose(TYPE);
    for (const c of address) this.choose(key("digits", c));
    if (picture !== undefined) this.picture(`${picture}-address`);
    this.choose(key("digits", "Next"));
    for (const c of code) this.choose(key("code", c));
    if (picture !== undefined) this.picture(`${picture}-code`);
    return this.choose(key("code", "Pair")).look(NOWHERE);
  }
  trace(): string {
    return `${this.#lines.join("\n")}\n${this.at + 100}\n`;
  }
}
