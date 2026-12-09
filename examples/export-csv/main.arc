module exportcsv @0.1.0 {
  meta {
    owner: "@arcod"
    status: "draft"
    since: "2026-12-09"
  }
}

use capability arcod.std.hash @1

// B284: a Python body that exports rows needs a sink csv.writer can write to.
// `from io import StringIO` is that sink: an in-memory buffer, no file. The
// build admits the buffer and still refuses io.open, io.FileIO and open().
service Report : http {
  language: python

  uses digest: hash

  effects {
    allow digest.digest
    deny net, fs, exec
  }

  contract {
    // A comma in the note is quoted by csv, not by the body, and the digest of
    // the text is the export's ETag.
    public op report() -> { text: string, digest: string, rows: int } {
      route: "GET /v1/report.csv"
      effects: digest.digest
    }
  }

  examples {

    example writes_two_rows {
      when {
        let out = report()
      }
      then {
        out.rows == 2
        out.text != ""
        out.digest != ""
      }
    }
  }
}

environment dev {
  bind digest -> local
  deploy docker
}
