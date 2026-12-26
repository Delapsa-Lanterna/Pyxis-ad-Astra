package com.delapsalanterna.pyxis.javaanalysis;

import java.util.*;
import org.eclipse.jdt.core.JavaConventions;
import org.eclipse.jdt.core.compiler.IProblem;
import org.eclipse.jdt.core.dom.*;

/** Rebind a proposed edit under the project's real classpath and unsaved working copies. */
final class SourceChecks {
  static boolean identifier(AnalysisProject project, String name) {
    return name != null
        && JavaConventions.validateIdentifier(name, project.language, project.language).isOK();
  }

  static boolean sameComments(
      CompilationUnit before, String original, CompilationUnit after, String updated) {
    var left = comments(before, original);
    var right = comments(after, updated);
    Collections.sort(left);
    Collections.sort(right);
    return left.equals(right);
  }

  static CompilationUnit preview(AnalysisProject project, String file, String text) {
    ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setProject(project.javaProject);
    parser.setWorkingCopyOwner(project.owner);
    parser.setUnitName(project.resources.get(file).getFullPath().toString());
    parser.setSource(text.toCharArray());
    parser.setResolveBindings(true);
    parser.setBindingsRecovery(true);
    parser.setStatementsRecovery(true);
    return (CompilationUnit) parser.createAST(null);
  }

  static boolean newErrors(CompilationUnit before, CompilationUnit after) {
    Map<String, Integer> errors = new HashMap<>();
    for (IProblem problem : before.getProblems())
      if (problem.isError())
        errors.merge(problem.getID() + "|" + problem.getMessage(), 1, Integer::sum);
    for (IProblem problem : after.getProblems())
      if (problem.isError()
          && errors.merge(problem.getID() + "|" + problem.getMessage(), -1, Integer::sum) < 0)
        return true;
    return false;
  }

  static List<String> comments(CompilationUnit ast, String text) {
    List<String> result = new ArrayList<>();
    for (Object raw : ast.getCommentList()) {
      Comment item = (Comment) raw;
      result.add(
          text.substring(item.getStartPosition(), item.getStartPosition() + item.getLength()));
    }
    return result;
  }

  static Protocol.TextEdit difference(String source, String updated) {
    int start = 0, left = source.length(), right = updated.length();
    while (start < left && start < right && source.charAt(start) == updated.charAt(start)) start++;
    while (start < left && start < right && source.charAt(left - 1) == updated.charAt(right - 1)) {
      left--;
      right--;
    }
    // Edits cross CodeMirror's normalized line endings and must cover both code units of CRLF.
    if (split(source, start) || split(updated, start)) start--;
    if (split(source, left) || split(updated, right)) {
      left++;
      right++;
    }
    return new Protocol.TextEdit(start, left, updated.substring(start, right));
  }

  private static boolean split(String text, int offset) {
    return offset > 0
        && offset < text.length()
        && (text.startsWith("\r\n", offset - 1)
            || Character.isSurrogatePair(text.charAt(offset - 1), text.charAt(offset)));
  }

  private SourceChecks() {}
}
