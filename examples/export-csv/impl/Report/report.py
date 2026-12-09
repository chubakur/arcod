import csv
from io import StringIO


# csv writes into any object with write(); StringIO is the buffer, so the
# report never touches the container's filesystem (B284). The digest of the
# text is the export's ETag.
def report(input, io):
    sink = StringIO()
    writer = csv.writer(sink)
    writer.writerow(["id", "note"])
    writer.writerow(["1", "a,b"])
    text = sink.getvalue()
    return {"text": text, "digest": io.digest("sha256", text), "rows": 2}
