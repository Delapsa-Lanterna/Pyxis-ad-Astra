package com.delapsalanterna.pyxis.javaanalysis;

import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.compiler.*;
import org.eclipse.jdt.core.dom.*;

/** Keep completion proposals tied to one buffer and one invocation. */
final class EditorCompletion {
  record Call(String name, int position, int argument) {}

  private static int afterToken(IScanner scanner, int from, int end, int token)
      throws InvalidInputException {
    if (from >= end) return -1;
    scanner.resetTo(from, end - 1);
    return scanner.getNextToken() == token ? scanner.getCurrentTokenEndPosition() + 1 : -1;
  }

  static Call call(AnalysisProject project, String file, int offset, String source)
      throws Exception {
    project.analyze();
    IScanner scanner =
        ToolFactory.createScanner(false, false, false, project.language, project.language);
    scanner.setSource(source.toCharArray());
    // The caret can be on the first letter of the callee or just after a nested call.
    ASTNode node =
        NodeFinder.perform(project.asts.get(file), offset, offset < source.length() ? 1 : 0);
    try {
      for (; node != null; node = node.getParent()) {
        ASTNode target;
        if (node instanceof MethodInvocation invocation) target = invocation.getName();
        else if (node instanceof SuperMethodInvocation inherited) target = inherited.getName();
        else if (node instanceof ClassInstanceCreation creation) {
          if (creation.getAnonymousClassDeclaration() != null
              && offset >= creation.getAnonymousClassDeclaration().getStartPosition()) continue;
          target = creation.getType();
        } else continue;
        if (offset < target.getStartPosition()) continue;
        // Delimiters inside comments do not start a call or advance the parameter.
        int end = node.getStartPosition() + node.getLength();
        int start =
            afterToken(
                scanner,
                target.getStartPosition() + target.getLength(),
                end,
                ITerminalSymbols.TokenNameLPAREN);
        if (start < 0) continue;
        String name =
            target instanceof Type type && type.resolveBinding() != null
                ? type.resolveBinding().getErasure().getName()
                : target.toString();
        int argument = 0;
        for (Object raw : AstFacts.arguments(node)) {
          ASTNode expression = (ASTNode) raw;
          int next = expression.getStartPosition() + expression.getLength();
          if (offset <= next) break;
          int comma = afterToken(scanner, next, end, ITerminalSymbols.TokenNameCOMMA);
          if (comma < 0 || comma > offset) break;
          argument++;
        }
        return new Call(name, start, argument);
      }
    } catch (InvalidInputException incomplete) {
      return null;
    }
    // A half-typed invocation at EOF can have no AST node. JDT tokens skip strings and comments.
    if (offset == 0) return null;
    scanner.resetTo(0, offset - 1);
    ArrayDeque<Call> stack = new ArrayDeque<>();
    String previous = "";
    try {
      for (int token; (token = scanner.getNextToken()) != ITerminalSymbols.TokenNameEOF; ) {
        switch (token) {
          case ITerminalSymbols.TokenNameLPAREN ->
              stack.push(new Call(previous, scanner.getCurrentTokenEndPosition() + 1, 0));
          case ITerminalSymbols.TokenNameLBRACKET, ITerminalSymbols.TokenNameLBRACE ->
              stack.push(new Call("", 0, 0));
          case ITerminalSymbols.TokenNameRPAREN,
              ITerminalSymbols.TokenNameRBRACKET,
              ITerminalSymbols.TokenNameRBRACE -> {
            if (!stack.isEmpty()) stack.pop();
          }
          case ITerminalSymbols.TokenNameCOMMA -> {
            if (!stack.isEmpty()) {
              Call top = stack.pop();
              stack.push(new Call(top.name, top.position, top.argument + 1));
            }
          }
        }
        previous =
            token == ITerminalSymbols.TokenNameIdentifier
                ? new String(scanner.getCurrentTokenSource())
                : "";
      }
    } catch (InvalidInputException incomplete) {
      return null;
    }
    for (Call entry : stack) if (!entry.name.isEmpty()) return entry;
    return null;
  }

  static int score(CompletionProposal item) {
    int score = item.getRelevance();
    if (item.getKind() == CompletionProposal.TYPE_REF) {
      String name = new String(item.getCompletion());
      if (name.indexOf('.') < 0) score += 14;
      else if (name.startsWith("com.fs.starfarer.api.")) score += 9;
      else if (name.startsWith("java.util.")) score += 4;
    } else if (item.getKind() == CompletionProposal.LOCAL_VARIABLE_REF
        || item.getKind() == CompletionProposal.METHOD_REF
        || item.getKind() == CompletionProposal.FIELD_REF) score += 12;
    return score;
  }

  static List<Protocol.Completion> candidates(
      AnalysisProject project, ICompilationUnit unit, int offset, Call call) throws Exception {
    List<CompletionProposal> raw = new ArrayList<>();
    unit.codeComplete(
        call == null ? offset : call.position,
        new CompletionRequestor() {
          @Override
          public void accept(CompletionProposal item) {
            if (item.getCompletion() == null) return;
            if (call != null) {
              if (item.getKind() != CompletionProposal.METHOD_REF
                  && item.getKind() != CompletionProposal.CONSTRUCTOR_INVOCATION) return;
              if (item.getName() == null || !call.name.equals(new String(item.getName()))) return;
            } else if (item.getCompletion().length == 0
                || item.getKind() == CompletionProposal.POTENTIAL_METHOD_DECLARATION) return;
            raw.add(item);
          }
        },
        project.owner,
        null);
    raw.sort(Comparator.comparingInt(EditorCompletion::score).reversed());
    List<Protocol.Completion> result = new ArrayList<>();
    String source = unit.getSource();
    SourceImports.Insertion header = null;
    int from = offset, end = offset;
    while (from > 0 && Character.isJavaIdentifierPart(source.codePointBefore(from)))
      from -= Character.charCount(source.codePointBefore(from));
    while (end < source.length() && Character.isJavaIdentifierPart(source.codePointAt(end)))
      end += Character.charCount(source.codePointAt(end));
    for (var item : raw) {
      if (result.size() == 250) break;
      int kind = item.getKind();
      String role =
          switch (kind) {
            case CompletionProposal.TYPE_REF ->
                Flags.isInterface(item.getFlags())
                    ? "interface"
                    : Flags.isEnum(item.getFlags()) ? "enum" : "class";
            case CompletionProposal.METHOD_REF,
                    CompletionProposal.CONSTRUCTOR_INVOCATION,
                    CompletionProposal.METHOD_NAME_REFERENCE ->
                "method";
            case CompletionProposal.FIELD_REF -> "field";
            case CompletionProposal.LOCAL_VARIABLE_REF, CompletionProposal.VARIABLE_DECLARATION ->
                "variable";
            case CompletionProposal.PACKAGE_REF -> "namespace";
            case CompletionProposal.KEYWORD -> "keyword";
            default -> "text";
          };
      String text = new String(item.getCompletion()),
          signature = item.getSignature() == null ? "" : new String(item.getSignature());
      String detail = signature.isEmpty() ? "" : Signature.toString(signature);
      String name = item.getName() == null ? text : new String(item.getName());
      String owner = "";
      List<String> names = List.of(), parameters = List.of();
      List<Protocol.TextEdit> imports = List.of();
      if (kind == CompletionProposal.TYPE_REF && !signature.isEmpty()) {
        String fullName = Signature.toString(Signature.getTypeErasure(signature));
        name = Signature.getSimpleName(fullName);
        if (item.getReplaceStart() < from
            && fullName.startsWith(source.substring(item.getReplaceStart(), from))) text = name;
        else if (text.equals(fullName)
            && !text.equals(name)
            && item.getReplaceStart() == from
            && from > 0
            && source.charAt(from - 1) != '.') {
          if (header == null) header = SourceImports.insertion(source, project.language);
          var addition = header.add(fullName, name, from);
          if (addition != null) {
            imports = List.of(addition);
            text = name;
          }
        }
      }
      if ((role.equals("method") || role.equals("field"))
          && item.getDeclarationSignature() != null) {
        owner = Signature.toString(new String(item.getDeclarationSignature()));
      }
      if (role.equals("method") && !signature.isEmpty()) {
        parameters =
            Arrays.stream(Signature.getParameterTypes(signature)).map(Signature::toString).toList();
        char[][] labels = item.findParameterNames(null);
        if (labels != null) names = Arrays.stream(labels).map(String::new).toList();
        if (call == null) {
          if (text.endsWith("();") && source.startsWith(";", end))
            text = text.substring(0, text.length() - 1);
          if (text.endsWith("()") && source.startsWith("(", end))
            text = text.substring(0, text.length() - 2);
        }
      }
      if (!name.isEmpty())
        result.add(
            new Protocol.Completion(
                name,
                text,
                detail,
                call == null ? from : item.getReplaceStart(),
                call == null ? end : item.getReplaceEnd(),
                score(item),
                role,
                owner,
                parameters,
                names,
                imports));
    }
    return result;
  }

  private EditorCompletion() {}
}
