package com.delapsalanterna.pyxis.javaanalysis;

import java.util.*;
import org.eclipse.jdt.core.*;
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
    return parseUnit(project, project.resources.get(file).getFullPath().toString(), text);
  }

  static CompilationUnit parseUnit(AnalysisProject project, String unitName, String text) {
    ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setProject(project.javaProject);
    parser.setWorkingCopyOwner(project.owner);
    parser.setUnitName(unitName);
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

  static Map<String, CompilationUnit> rebind(
      AnalysisProject project, Map<String, List<Protocol.TextEdit>> edits, Set<String> inspected)
      throws Exception {
    return rebind(project, edits, inspected, Map.of());
  }

  static Map<String, CompilationUnit> rebind(
      AnalysisProject project,
      Map<String, List<Protocol.TextEdit>> edits,
      Set<String> inspected,
      Map<String, String> packages)
      throws Exception {
    Map<String, CompilationUnit> result = new LinkedHashMap<>();
    Map<ICompilationUnit, String> names = new HashMap<>();
    List<ICompilationUnit> copies = new ArrayList<>(), changed = new ArrayList<>();
    WorkingCopyOwner owner = new WorkingCopyOwner() {};
    try {
      for (var entry : project.copies.entrySet()) {
        ICompilationUnit copy =
            JavaCore.createCompilationUnitFrom(project.resources.get(entry.getKey()))
                .getWorkingCopy(owner, null);
        copies.add(copy);
        if (packages.containsKey(entry.getKey())) {
          // Shadow the old location while resolving the new package, without publishing either.
          copy.getBuffer().setContents("");
          var root = (IPackageFragmentRoot) copy.getAncestor(IJavaElement.PACKAGE_FRAGMENT_ROOT);
          copy =
              root.getPackageFragment(packages.get(entry.getKey()))
                  .getCompilationUnit(copy.getElementName())
                  .getWorkingCopy(owner, null);
          copies.add(copy);
        }
        List<Protocol.TextEdit> ranges = edits.get(entry.getKey());
        if (ranges != null) ranges.sort(Comparator.comparingInt(Protocol.TextEdit::from));
        copy.getBuffer()
            .setContents(
                ranges == null
                    ? entry.getValue().getSource()
                    : EditorQueries.apply(entry.getValue().getSource(), ranges));
        names.put(copy, entry.getKey());
        if (inspected.contains(entry.getKey())) changed.add(copy);
      }
      ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
      parser.setProject(project.javaProject);
      parser.setWorkingCopyOwner(owner);
      parser.setResolveBindings(true);
      parser.createASTs(
          changed.toArray(ICompilationUnit[]::new),
          new String[0],
          new ASTRequestor() {
            @Override
            public void acceptAST(ICompilationUnit unit, CompilationUnit ast) {
              result.put(names.get(unit), ast);
            }
          },
          null);
      if (!result.keySet().equals(inspected))
        throw new IllegalStateException("Incomplete working copy analysis");
      return result;
    } finally {
      for (ICompilationUnit copy : copies) copy.discardWorkingCopy();
    }
  }

  static List<String> calls(
      CompilationUnit ast, Set<String> keys, String next, List<Integer> order) {
    List<String> result = new ArrayList<>();
    ast.accept(
        new ASTVisitor() {
          @Override
          public void preVisit(ASTNode node) {
            if (AstFacts.callGroup(node) == null) return;
            IBinding binding = AstFacts.binding(node);
            if (!(binding instanceof IMethodBinding method)) {
              result.add("unresolved");
              return;
            }
            method = method.getMethodDeclaration();
            boolean target = keys.contains(method.getKey());
            String[] signature = parameters(method);
            if (target && !order.isEmpty()) {
              String[] original = signature;
              signature = order.stream().map(i -> original[i]).toArray(String[]::new);
            }
            result.add(
                method.getDeclaringClass().getTypeDeclaration().getQualifiedName()
                    + "|"
                    + (target ? next : method.getName())
                    + Arrays.toString(signature));
          }
        });
    return result;
  }

  static String[] parameters(IMethodBinding method) {
    return Arrays.stream(method.getParameterTypes())
        .map(type -> type.getErasure().getQualifiedName())
        .toArray(String[]::new);
  }

  private SourceChecks() {}
}
