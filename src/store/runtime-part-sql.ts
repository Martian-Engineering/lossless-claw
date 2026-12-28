// These fragments use the message_parts alias mp. Import and replay read the
// original persisted provenance; runtime queries never hydrate that metadata.
const receiptType = "json_type(mp.metadata, '$.hermesSource')";
const withoutReceipt = "json_remove(mp.metadata, '$.hermesSource')";

// CASE checks the reserved ID before touching a split archive's metadata.
export const RUNTIME_PART_VISIBLE = `CASE
  WHEN substr(mp.part_id, 1, 15) = 'hermes-archive:' THEN 0
  WHEN NOT json_valid(mp.metadata) THEN 1
  WHEN json_type(mp.metadata, '$.hermesArchive') = 'object' THEN 0
  WHEN mp.part_type = 'agent' AND mp.text_content IS NULL
    AND mp.tool_call_id IS NULL AND mp.tool_name IS NULL
    AND mp.tool_input IS NULL AND mp.tool_output IS NULL
    AND ${receiptType} = 'object' AND ${withoutReceipt} = '{}' THEN 0
  ELSE 1
END`;

export const RUNTIME_PART_METADATA = `CASE
  WHEN json_valid(mp.metadata) THEN CASE
    WHEN ${receiptType} = 'object' THEN ${withoutReceipt}
    ELSE mp.metadata
  END
  ELSE mp.metadata
END`;
