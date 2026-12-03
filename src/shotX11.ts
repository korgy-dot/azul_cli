import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

/** An X11 top-level window and every process with a window inside it. */
export interface X11Window {
  id: number;
  title: string;
  /** WM_CLASS, instance and class */
  appId: string;
  pids: number[];
}

const pad4 = (n: number) => (n + 3) & ~3;

/** MIT-MAGIC-COOKIE-1 for the display from the Xauthority file, if any. */
function xauthCookie(display: string): Buffer {
  try {
    const file = fs.readFileSync(
      process.env.XAUTHORITY ?? path.join(os.homedir(), ".Xauthority"),
    );
    // entry: family u16, then address, display number, auth name, auth data,
    // each as a big-endian u16 length and that many bytes
    for (let at = 0; at + 2 < file.length; ) {
      at += 2;
      const fields: Buffer[] = [];
      for (let i = 0; i < 4; i++) {
        const length = file.readUInt16BE(at);
        fields.push(file.subarray(at + 2, at + 2 + length));
        at += 2 + length;
      }
      const [, number, name, data] = fields;
      if (
        name.toString() === "MIT-MAGIC-COOKIE-1" &&
        (number.length === 0 || number.toString() === display)
      ) {
        return data;
      }
    }
  } catch {
    // no file: XWayland without access control
  }
  return Buffer.alloc(0);
}

/**
 * A minimal X11 client: enough of the core protocol to list windows and read
 * their pixels. Studio under Wine or Rosemary is an X11 application, so on
 * Wayland it lives on XWayland, where this works on every desktop (KDE and
 * GNOME included) with no screenshot tool installed.
 */
export async function connectX11() {
  const display = /:(\d+)/.exec(process.env.DISPLAY ?? "")?.[1];
  if (display === undefined) throw new Error("no X11 display ($DISPLAY unset)");
  const socket = net.connect(`/tmp/.X11-unix/X${display}`);

  // Replies come back in request order; every request used here has one.
  const waiting: [(reply: Buffer) => void, (error: Error) => void][] = [];
  let pending = Buffer.alloc(0);
  let ready = false;
  const fail = (error: Error) => {
    socket.destroy();
    for (const [, reject] of waiting.splice(0)) reject(error);
  };
  socket.on("error", (error) => fail(new Error(`X11: ${error.message}`)));
  socket.setTimeout(10_000, () => fail(new Error("X11 server timed out")));
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 8) return;
      // setup reply: length at 6 in words after 8 bytes; replies: 32 bytes
      // plus a length at 4; errors (0) and events are 32 bytes flat
      const size = !ready
        ? 8 + pending.readUInt16LE(6) * 4
        : pending[0] === 1
          ? 32 + pending.readUInt32LE(4) * 4
          : 32;
      if (pending.length < size) return;
      const packet = pending.subarray(0, size);
      pending = pending.subarray(size);
      if (ready && packet[0] > 1) continue; // an event
      const failed = packet[0] !== 1;
      const [resolve, reject] = waiting.shift() ?? [];
      if (!failed) resolve?.(packet);
      else if (ready) reject?.(new Error(`X11 error ${packet[1]}`));
      else {
        const refused = new Error("X11 server refused the connection");
        reject?.(refused);
        fail(refused);
      }
      ready = true;
    }
  });
  const request = (bytes: Buffer) =>
    new Promise<Buffer>((resolve, reject) => {
      waiting.push([resolve, reject]);
      socket.write(bytes);
    });
  const words = (opcode: number, detail: number, ...values: number[]) => {
    const bytes = Buffer.alloc(4 + values.length * 4);
    bytes[0] = opcode;
    bytes[1] = detail;
    bytes.writeUInt16LE(1 + values.length, 2);
    values.forEach((value, i) => bytes.writeUInt32LE(value >>> 0, 4 + i * 4));
    return request(bytes);
  };

  const cookie = xauthCookie(display);
  const authName = cookie.length ? "MIT-MAGIC-COOKIE-1" : "";
  const hello = Buffer.alloc(12 + pad4(authName.length) + pad4(cookie.length));
  hello.write("l"); // little-endian
  hello.writeUInt16LE(11, 2);
  hello.writeUInt16LE(authName.length, 6);
  hello.writeUInt16LE(cookie.length, 8);
  hello.write(authName, 12);
  cookie.copy(hello, 12 + pad4(authName.length));
  const setup = await request(hello);
  // the first screen's root follows the vendor string and pixmap formats
  const root = setup.readUInt32LE(
    40 + pad4(setup.readUInt16LE(24)) + 8 * setup[29],
  );

  const atom = async (name: string) => {
    const bytes = Buffer.alloc(8 + pad4(name.length));
    bytes[0] = 16; // InternAtom
    bytes.writeUInt16LE(bytes.length / 4, 2);
    bytes.writeUInt16LE(name.length, 4);
    bytes.write(name, 8);
    return (await request(bytes)).readUInt32LE(8);
  };
  /** GetProperty: the raw value and how many items it holds */
  const property = async (window: number, name: number) => {
    const reply = await words(20, 0, window, name, 0, 0, 0x100000);
    const items = reply.readUInt32LE(16);
    return { items, value: reply.subarray(32, 32 + items * (reply[1] / 8)) };
  };
  const atoms = {
    clients: await atom("_NET_CLIENT_LIST"),
    name: await atom("_NET_WM_NAME"),
    pid: await atom("_NET_WM_PID"),
    legacyName: 39, // WM_NAME
    class: 67, // WM_CLASS
  };
  const pidOf = async (window: number) => {
    const { items, value } = await property(window, atoms.pid);
    return items ? [value.readUInt32LE(0)] : [];
  };

  return {
    close: () => socket.destroy(),

    /** The window manager's client list, with titles and owning processes. */
    async windows(): Promise<X11Window[]> {
      const list = await property(root, atoms.clients);
      const found: X11Window[] = [];
      for (let i = 0; i < list.items; i++) {
        const id = list.value.readUInt32LE(i * 4);
        try {
          const name = await property(id, atoms.name);
          const title = name.items
            ? name.value
            : (await property(id, atoms.legacyName)).value;
          const appId = (await property(id, atoms.class)).value;
          // A Wine virtual desktop belongs to explorer.exe; the programs
          // inside it own its child windows (QueryTree lists them).
          const tree = await words(15, 0, id);
          const pids = await pidOf(id);
          for (let child = 0; child < tree.readUInt16LE(16); child++) {
            pids.push(...(await pidOf(tree.readUInt32LE(32 + child * 4))));
          }
          found.push({
            id,
            title: title.toString(),
            appId: appId.toString().replace(/\0/g, " ").trim(),
            pids: [...new Set(pids)],
          });
        } catch {
          // window closed while we were asking about it
        }
      }
      return found;
    },

    /** Read a window's pixels (GetImage) and write them as a PNG. */
    async capture(window: number, outputPath: string): Promise<void> {
      const geometry = await words(14, 0, window);
      const width = geometry.readUInt16LE(16);
      const height = geometry.readUInt16LE(18);
      // ZPixmap, all planes; xy and size packed as two 16-bit pairs
      const image = await words(
        73,
        2,
        window,
        0,
        (height << 16) | width,
        0xffffffff,
      );
      const pixels = image.subarray(32);
      if (pixels.length < width * height * 4) {
        throw new Error(`unsupported X11 pixel format (depth ${image[1]})`);
      }
      // BGRX rows -> PNG scanlines: a filter byte, then RGB
      const raw = Buffer.alloc((width * 3 + 1) * height);
      for (let y = 0, from = 0, to = 0; y < height; y++) {
        to++;
        for (let x = 0; x < width; x++, from += 4) {
          raw[to++] = pixels[from + 2];
          raw[to++] = pixels[from + 1];
          raw[to++] = pixels[from];
        }
      }
      const header = Buffer.alloc(13);
      header.writeUInt32BE(width, 0);
      header.writeUInt32BE(height, 4);
      header.set([8, 2], 8); // 8 bits per channel, RGB
      const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const sizes = Buffer.alloc(8);
        sizes.writeUInt32BE(data.length, 0);
        sizes.writeUInt32BE(zlib.crc32(body), 4);
        return Buffer.concat([sizes.subarray(0, 4), body, sizes.subarray(4)]);
      };
      fs.writeFileSync(
        outputPath,
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          chunk("IHDR", header),
          chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
          chunk("IEND", Buffer.alloc(0)),
        ]),
      );
    },
  };
}
