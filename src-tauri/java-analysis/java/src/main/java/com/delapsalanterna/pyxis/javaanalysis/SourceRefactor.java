package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.util.*;
import org.eclipse.jdt.core.dom.ITypeBinding;

/** Plans edits without modifying either the source directories or their working copies. */
final class SourceRefactor {
  static JsonObject plan(
      AnalysisProject project, Protocol.Request request, String file, JsonObject result)
      throws Exception {
    Map<String, List<Protocol.TextEdit>> edits = new LinkedHashMap<>();
    Map<String, String> moves = new HashMap<>();
    List<String> conflicts = new ArrayList<>();
    if (Set.of("imports", "quickImport", "unusedImports").contains(request.purpose()))
      SourceImports.plan(project, request, file, edits, result, conflicts);
    else if (request.purpose().equals("removeBom")) {
      if (project.copies.get(file).getSource().startsWith("\ufeff"))
        edits.put(file, new ArrayList<>(List.of(new Protocol.TextEdit(0, 1, ""))));
    } else if (request.purpose().equals("format"))
      SourceFormat.plan(project, request, file, edits, conflicts);
    else if (SourceGeneration.PURPOSES.contains(request.purpose()))
      SourceGeneration.plan(project, request, file, edits, result, conflicts);
    else if (Set.of("extractLocal", "extractMethod").contains(request.purpose()))
      SourceExtract.plan(project, request, file, edits, conflicts);
    else if (request.purpose().equals("changeSignature"))
      SourceSignature.plan(project, request, file, edits, result, conflicts);
    else if (request.purpose().equals("moveType"))
      SourceMove.plan(project, request, file, edits, moves, result, conflicts);
    else if (request.purpose().equals("rename"))
      SourceRename.plan(project, request, file, edits, moves, result, conflicts);
    else throw new IllegalArgumentException("Unknown source assistance purpose");
    JsonArray files = new JsonArray();
    if (conflicts.isEmpty() && !result.has("choices"))
      for (var entry : edits.entrySet()) {
        entry.getValue().sort(Comparator.comparingInt(Protocol.TextEdit::from));
        files.add(
            Protocol.JSON.toJsonTree(
                new Protocol.SourceEdit(
                    entry.getKey(),
                    project.versions.get(entry.getKey()),
                    project.copies.get(entry.getKey()).getSource(),
                    moves.get(entry.getKey()),
                    entry.getValue())));
      }
    result.add("files", files);
    result.add("conflicts", Protocol.JSON.toJsonTree(conflicts));
    return result;
  }

  static void reportTypes(JsonObject result, ITypeBinding type) {
    if (type.isTypeVariable() || type.isLocal()) return;
    JsonArray names = new JsonArray();
    collectTypes(names, type);
    result.add("affectedTypes", names);
  }

  private static void collectTypes(JsonArray names, ITypeBinding type) {
    names.add(type.getBinaryName());
    for (var member : type.getDeclaredTypes()) collectTypes(names, member);
  }

  private SourceRefactor() {}
}
