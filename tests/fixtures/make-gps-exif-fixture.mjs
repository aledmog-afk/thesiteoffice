// Regenerates tests/fixtures/gps-exif-sample.jpg (a tiny real JPEG with
// genuine embedded GPS EXIF) and tests/fixtures/plain-sample.jpg (the
// same image with no EXIF at all, for a negative-control assertion).
// Not run as part of `npm test` — the fixtures are committed binaries,
// regenerated only if they ever need to change. Needs `piexifjs`,
// which is NOT a project dependency (deliberately, to avoid adding an
// EXIF-writing library to package.json just for a one-off fixture):
// run `npm install piexifjs --no-save` in a scratch directory first,
// then run this script with Node able to resolve it (e.g. from that
// same scratch directory, pointing its two argv paths back at this
// tests/fixtures/ folder).
//
// Usage: node make-gps-exif-fixture.mjs <plain-sample.jpg> <gps-exif-sample.jpg>
// where <plain-sample.jpg> is any small baseline JPEG with no EXIF
// (e.g. `convert -size 40x30 xc:skyblue plain-sample.jpg` via ImageMagick).
import piexif from "piexifjs";
import fs from "node:fs";

const [, , plainJpegPath, outPath] = process.argv;
const plainBytes = fs.readFileSync(plainJpegPath);
const binaryStr = plainBytes.toString("binary");

const gpsIfd = {
  [piexif.GPSIFD.GPSVersionID]: [2, 2, 0, 0],
  [piexif.GPSIFD.GPSLatitudeRef]: "N",
  [piexif.GPSIFD.GPSLatitude]: [[51, 1], [30, 1], [1500, 100]],
  [piexif.GPSIFD.GPSLongitudeRef]: "W",
  [piexif.GPSIFD.GPSLongitude]: [[0, 1], [7, 1], [2700, 100]],
};
const zerothIfd = {
  [piexif.ImageIFD.Make]: "TestCam",
  [piexif.ImageIFD.Model]: "UnitTest",
};
const exifBytes = piexif.dump({ "0th": zerothIfd, GPS: gpsIfd });
const newBinary = piexif.insert(exifBytes, binaryStr);
fs.writeFileSync(outPath, Buffer.from(newBinary, "binary"));
console.log("wrote", outPath, fs.statSync(outPath).size, "bytes");
