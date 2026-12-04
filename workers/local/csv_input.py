"""Read and validate the bounded CSV dialect used by local workers."""
import csv
import io


def csv_table(stream, limits):
    raw = stream.read(limits["max_input_bytes"] + 1)
    if len(raw) > limits["max_input_bytes"]:
        raise ValueError("CSV exceeds the input byte limit")
    reader = csv.reader(io.StringIO(raw.decode("utf-8-sig"), newline=""), strict=True)
    names = next(reader, [])
    if not 1 <= len(names) <= limits["max_columns"]:
        raise ValueError("CSV header missing or too many columns")
    if any(not name.strip() or len(name.encode("utf-8")) > limits["max_header_name_bytes"]
           for name in names):
        raise ValueError("CSV header name blank or too long")
    if len(set(names)) != len(names):
        raise ValueError("duplicate CSV header")

    def rows():
        for index, row in enumerate(reader):
            if index >= limits["max_data_rows"]:
                raise ValueError("CSV exceeds the data row limit")
            if len(row) != len(names):
                raise ValueError(f"CSV record ending at line {reader.line_num} has the wrong column count")
            yield row

    return names, rows()
