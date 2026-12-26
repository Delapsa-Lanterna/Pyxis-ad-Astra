package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;

/** Completion and edit plans share the project's current unsaved source snapshot. */
final class SourceAssistance {
  static JsonObject query(AnalysisProject project, Protocol.Request request) throws Exception {
    if (request.revision() != project.revision)
      throw new Protocol.Failure(
          "engine.stale_project", "Project revision is stale", request.file(), request.offset());
    String file = project.key(request.file());
    ICompilationUnit unit = project.copies.get(file);
    if (unit == null)
      throw new Protocol.Failure(
          "engine.source_unavailable", "Source unavailable", file, request.offset());
    JsonObject result =
        AstFacts.object(
            "assistance",
            true,
            "purpose",
            request.purpose(),
            "revision",
            project.revision,
            "file",
            file,
            "version",
            project.versions.get(file));
    if (request.purpose().equals("validate")) return result;
    if (List.of("complete", "signature").contains(request.purpose())) {
      int offset = request.offset();
      if (offset < 0 || offset > unit.getBuffer().getLength())
        throw new Protocol.Failure("engine.invalid_offset", "Offset outside source", file, offset);
      EditorCompletion.Call call = null;
      if (request.purpose().equals("signature")) {
        call = EditorCompletion.call(project, file, offset, unit.getSource());
        if (call == null) return result;
        result.addProperty("argument", call.argument());
      }
      result.add(
          "candidates",
          Protocol.JSON.toJsonTree(EditorCompletion.candidates(project, unit, offset, call)));
      return result;
    }
    project.analyze();
    return SourceRefactor.plan(project, request, file, result);
  }

  private SourceAssistance() {}
}
