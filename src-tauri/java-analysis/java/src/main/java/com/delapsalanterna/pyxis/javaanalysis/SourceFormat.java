package com.delapsalanterna.pyxis.javaanalysis;

import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;
import org.eclipse.jdt.core.formatter.*;
import org.eclipse.jface.text.Document;

final class SourceFormat {
  static String newline(String source) {
    int end = source.indexOf('\n');
    if (end < 0) return source.indexOf('\r') < 0 ? "\n" : "\r";
    return source.startsWith("\r\n", end - 1) ? "\r\n" : "\n";
  }

  static CodeFormatter formatter(AnalysisProject project, Protocol.Request request) {
    Map<String, String> settings = project.javaProject.getOptions(true);
    String indent = request.choices() == null ? null : request.choices().get("indent");
    boolean tabs = "tab".equals(indent);
    String width = indent != null && indent.matches("[1-8]") ? indent : "4";
    settings.put(
        DefaultCodeFormatterConstants.FORMATTER_TAB_CHAR, tabs ? JavaCore.TAB : JavaCore.SPACE);
    settings.put(DefaultCodeFormatterConstants.FORMATTER_TAB_SIZE, width);
    settings.put(DefaultCodeFormatterConstants.FORMATTER_INDENTATION_SIZE, width);
    return ToolFactory.createCodeFormatter(settings);
  }

  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      List<String> conflicts)
      throws Exception {
    String source = project.copies.get(file).getSource();
    int bom = source.startsWith("\ufeff") ? 1 : 0;
    String raw = source.substring(bom);
    int start = 0, end = raw.length();
    if (request.choices() != null && request.choices().containsKey("end")) {
      start = Math.max(0, request.offset() - bom);
      end = Integer.parseInt(request.choices().get("end")) - bom;
      if (end <= start || end > raw.length())
        throw new Protocol.Failure(
            "engine.invalid_offset", "Invalid formatting range", file, request.offset());
    }
    var change =
        formatter(project, request)
            .format(CodeFormatter.K_COMPILATION_UNIT, raw, start, end - start, 0, newline(raw));
    if (change == null) {
      conflicts.add("format_unavailable");
      return;
    }
    Document document = new Document(raw);
    change.apply(document);
    String updated = source.substring(0, bom) + document.get();
    if (updated.equals(source)) return;
    CompilationUnit preview = SourceChecks.preview(project, file, updated);
    if (SourceChecks.newErrors(project.asts.get(file), preview)) {
      conflicts.add("edit_compilation_changed");
      return;
    }
    edits.put(file, new ArrayList<>(List.of(SourceChecks.difference(source, updated))));
  }

  private SourceFormat() {}
}
