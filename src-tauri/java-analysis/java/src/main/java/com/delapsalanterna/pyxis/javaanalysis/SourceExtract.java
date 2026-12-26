package com.delapsalanterna.pyxis.javaanalysis;

import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;

/**
 * Extract on the selected syntax node. Never lift an evaluation past other work or out of a branch.
 */
final class SourceExtract {
  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      List<String> conflicts)
      throws Exception {
    String source = project.copies.get(file).getSource(), name = request.name();
    CompilationUnit ast = project.asts.get(file);
    if (!SourceChecks.identifier(project, name)) {
      conflicts.add("invalid_identifier");
      return;
    }
    int start = request.offset(),
        end =
            request.choices() == null
                ? start
                : Integer.parseInt(request.choices().getOrDefault("end", String.valueOf(start)));
    if (start < 0 || end > source.length() || end <= start) {
      conflicts.add("extract_selection");
      return;
    }
    while (start < end && Character.isWhitespace(source.charAt(start))) start++;
    while (start < end && Character.isWhitespace(source.charAt(end - 1))) end--;
    ASTNode selected = NodeFinder.perform(ast, start, end - start);
    MethodDeclaration method = AstFacts.ancestor(selected, MethodDeclaration.class);
    boolean local = "extractLocal".equals(request.purpose());
    if (selected == null
        || method == null
        || method.getBody() == null
        || start == end
        || start < method.getBody().getStartPosition()
        || !(method.getParent() instanceof TypeDeclaration type)
        || type.resolveBinding() == null
        || type.isInterface()
        || AstFacts.ancestor(selected, AnonymousClassDeclaration.class) != null
        || AstFacts.ancestor(selected, LambdaExpression.class) != null) {
      conflicts.add("extract_selection");
      return;
    }
    // Keep return and any surrounding comments in the caller.
    if (selected instanceof ReturnStatement returned
        && span(selected, start, end)
        && returned.getExpression() != null) {
      selected = returned.getExpression();
      start = selected.getStartPosition();
      end = end(selected);
    }
    List<ASTNode> nodes = new ArrayList<>();
    ITypeBinding value = null;
    if (selected instanceof Expression expr && span(selected, start, end)) {
      value = expr.resolveTypeBinding();
      if (!usable(value)
          || expr instanceof Name n && !(n.resolveBinding() instanceof IVariableBinding)
          || expr instanceof VariableDeclarationExpression
          || expr instanceof LambdaExpression
          || expr instanceof MethodReference
          || expr instanceof ArrayInitializer
          || expr instanceof NullLiteral
          || expr instanceof TextBlock) {
        conflicts.add("extract_selection");
        return;
      }
      nodes.add(expr);
    } else if (!local) {
      Block block = AstFacts.ancestor(selected, Block.class);
      if (block != null)
        for (Object raw : block.statements()) {
          var statement = (Statement) raw;
          if (statement.getStartPosition() >= start && end(statement) <= end) nodes.add(statement);
        }
      if (nodes.isEmpty()
          || nodes.get(0).getStartPosition() != start
          || end(nodes.get(nodes.size() - 1)) != end) {
        conflicts.add("extract_selection");
        return;
      }
    } else {
      conflicts.add("extract_selection");
      return;
    }
    String raw = source.substring(start, end);
    List<Protocol.TextEdit> changes = new ArrayList<>();
    if (local) {
      var expression = (Expression) nodes.get(0);
      var statement = before(expression);
      if (statement == null || value.getName().equals("void")) {
        conflicts.add("extract_order");
        return;
      }
      if (used(method, name)) {
        conflicts.add("local_name_collision");
        return;
      }
      int pos = statement.getStartPosition();
      String prefix =
          "final "
              + SourceGeneration.typeName(value)
              + " "
              + name
              + " = "
              + raw
              + ";"
              + SourceFormat.newline(source)
              + SourceFormat.leading(source, pos);
      changes.add(new Protocol.TextEdit(pos, pos, prefix));
      changes.add(new Protocol.TextEdit(start, end, name));
    } else {
      if (used(type, name)
          || AstFacts.ancestors(type.resolveBinding()).stream()
              .anyMatch(
                  parent ->
                      Arrays.stream(parent.getDeclaredMethods())
                          .anyMatch(m -> m.getName().equals(name)))) {
        conflicts.add("method_signature_collision");
        return;
      }
      Capture capture = new Capture(start, end);
      nodes.forEach(node -> node.accept(capture));
      if (capture.unsafe) {
        conflicts.add("extract_flow");
        return;
      }
      if (capture.escapes(method)) {
        conflicts.add("extract_output");
        return;
      }
      List<String> parameters = new ArrayList<>(), arguments = new ArrayList<>();
      for (var variable : capture.inputs.values()) {
        if (!usable(variable.getType())) {
          conflicts.add("extract_selection");
          return;
        }
        parameters.add(SourceGeneration.typeName(variable.getType()) + " " + variable.getName());
        arguments.add(variable.getName());
      }
      boolean returns = value != null && !value.getName().equals("void");
      String decl =
          "private "
              + (Modifier.isStatic(method.getModifiers()) ? "static " : "")
              + (value == null ? "void" : SourceGeneration.typeName(value))
              + " "
              + name
              + "("
              + String.join(", ", parameters)
              + ")";
      if (!capture.exceptions.isEmpty()) decl += " throws " + String.join(", ", capture.exceptions);
      decl += " {" + (returns ? "return " : "") + raw + (value != null ? ";" : "") + "}";
      var member = SourceFormat.members(project, request, source, type, List.of(decl));
      changes.add(
          new Protocol.TextEdit(
              start,
              end,
              name + "(" + String.join(", ", arguments) + ")" + (value == null ? ";" : "")));
      changes.add(member);
    }
    String updated = EditorQueries.apply(source, changes);
    var preview = SourceChecks.preview(project, file, updated);
    if (SourceChecks.newErrors(ast, preview)) conflicts.add("edit_compilation_changed");
    else if (!calls(ast, null).equals(calls(preview, local ? null : name)))
      conflicts.add("method_binding_changed");
    else if (!SourceChecks.sameComments(ast, source, preview, updated))
      conflicts.add("edit_comments_changed");
    else edits.put(file, changes);
  }

  static boolean usable(ITypeBinding type) {
    return type != null
        && !type.isRecovered()
        && !type.isAnonymous()
        && !type.isNullType()
        && !type.isCapture()
        && !type.isIntersectionType();
  }

  private static int end(ASTNode n) {
    return n.getStartPosition() + n.getLength();
  }

  private static boolean span(ASTNode n, int start, int end) {
    return n.getStartPosition() == start && end(n) == end;
  }

  private static boolean used(ASTNode scope, String name) {
    boolean[] found = {false};
    scope.accept(
        new ASTVisitor() {
          @Override
          public boolean visit(SimpleName n) {
            if (n.getIdentifier().equals(name)) found[0] = true;
            return true;
          }
        });
    return found[0];
  }

  private static Statement before(Expression expression) {
    ASTNode current = expression;
    while (true) {
      ASTNode parent = current.getParent();
      if (parent instanceof Statement statement && statement.getParent() instanceof Block) {
        if (statement instanceof ReturnStatement
            || statement instanceof ThrowStatement
            || statement instanceof ExpressionStatement
            || statement instanceof VariableDeclarationStatement
            || statement instanceof IfStatement condition && current == condition.getExpression())
          return statement;
        return null;
      }
      if (parent instanceof ParenthesizedExpression
          || parent instanceof CastExpression
          || parent instanceof PrefixExpression
          || parent instanceof ConditionalExpression choice && current == choice.getExpression()
          || parent instanceof InfixExpression binary
              && (current == binary.getLeftOperand()
                  || current == binary.getRightOperand()
                      && binary.getOperator() != InfixExpression.Operator.CONDITIONAL_AND
                      && binary.getOperator() != InfixExpression.Operator.CONDITIONAL_OR
                      && (binary.getLeftOperand() instanceof NumberLiteral
                          || binary.getLeftOperand() instanceof SimpleName n
                              && local(n)
                              && n.resolveTypeBinding().isPrimitive()
                              && preservesLocals(expression)))
          || parent instanceof Assignment assignment
              && assignment.getOperator() == Assignment.Operator.ASSIGN
              && assignment.getRightHandSide() == current
              && assignment.getLeftHandSide() instanceof SimpleName left
              && local(left)
          || parent instanceof VariableDeclarationFragment v
              && v.getInitializer() == current
              && v.getParent() instanceof VariableDeclarationStatement decl
              && decl.fragments().get(0) == v
          || parent instanceof MethodInvocation call
              && (call.getExpression() == current
                  || (!call.arguments().isEmpty()
                      && call.arguments().get(0) == current
                      && (call.getExpression() == null
                          || call.getExpression() instanceof ThisExpression
                          || call.getExpression() instanceof Name n
                              && n.resolveBinding() instanceof ITypeBinding)))) {
        current = parent;
      } else return null;
    }
  }

  private static boolean preservesLocals(Expression expression) {
    // In x + x++ the value on the left must be read before the selected update.
    var capture = new Capture(expression.getStartPosition(), end(expression));
    expression.accept(capture);
    return !capture.unsafe;
  }

  private static boolean local(SimpleName name) {
    return name.resolveBinding() instanceof IVariableBinding variable && !variable.isField();
  }

  private static List<String> calls(CompilationUnit ast, String generated) {
    List<String> keys = new ArrayList<>();
    ast.accept(
        new ASTVisitor() {
          @Override
          public void preVisit(ASTNode node) {
            if (AstFacts.callGroup(node) == null) return;
            if (AstFacts.binding(node) instanceof IMethodBinding b) {
              if (!b.getName().equals(generated)) keys.add(b.getMethodDeclaration().getKey());
            } else keys.add("unresolved");
          }
        });
    Collections.sort(keys);
    return keys;
  }

  private static final class Capture extends ASTVisitor {
    final Map<String, IVariableBinding> inputs = new LinkedHashMap<>();
    final Set<String> locals = new HashSet<>(), exceptions = new LinkedHashSet<>();
    final int from, to;
    boolean unsafe;

    Capture(int from, int to) {
      this.from = from;
      this.to = to;
    }

    @Override
    public boolean preVisit2(ASTNode n) {
      if (n instanceof ReturnStatement
          || n instanceof YieldStatement
          || n instanceof BreakStatement
          || n instanceof ContinueStatement
          || n instanceof ConstructorInvocation
          || n instanceof SuperConstructorInvocation
          || n instanceof AnonymousClassDeclaration
          || n instanceof AbstractTypeDeclaration
          || n instanceof TextBlock
          || n instanceof LambdaExpression) unsafe = true;
      if (AstFacts.callGroup(n) != null && !(n instanceof MethodReference)) {
        if (AstFacts.binding(n) instanceof IMethodBinding b) {
          for (var ex : b.getExceptionTypes()) exceptions.add(SourceGeneration.typeName(ex));
        } else unsafe = true;
      }
      return !unsafe;
    }

    @Override
    public boolean visit(SimpleName n) {
      if (!local(n)) return true;
      var v = ((IVariableBinding) n.resolveBinding()).getVariableDeclaration();
      if (n.isDeclaration()) {
        locals.add(v.getKey());
        return true;
      }
      if (locals.contains(v.getKey())) return true;
      // Mutation of the captured reference would update a new parameter instead of its caller.
      ASTNode lhs = n;
      while (lhs.getParent() instanceof ParenthesizedExpression) lhs = lhs.getParent();
      var parent = lhs.getParent();
      if (parent instanceof Assignment a && a.getLeftHandSide() == lhs
          || parent instanceof PostfixExpression
          || parent instanceof PrefixExpression p
              && (p.getOperator() == PrefixExpression.Operator.INCREMENT
                  || p.getOperator() == PrefixExpression.Operator.DECREMENT)) unsafe = true;
      inputs.putIfAbsent(v.getKey(), v);
      return true;
    }

    boolean escapes(MethodDeclaration method) {
      if (locals.isEmpty()) return false;
      boolean[] found = {false};
      method.accept(
          new ASTVisitor() {
            @Override
            public boolean visit(SimpleName n) {
              if ((n.getStartPosition() < from || n.getStartPosition() >= to)
                  && n.resolveBinding() instanceof IVariableBinding v
                  && locals.contains(v.getVariableDeclaration().getKey())) found[0] = true;
              return true;
            }
          });
      return found[0];
    }
  }

  private SourceExtract() {}
}
