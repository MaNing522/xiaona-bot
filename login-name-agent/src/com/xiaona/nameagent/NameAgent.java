package com.xiaona.nameagent;

import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;

/**
 * 登录服兼容中文游戏ID。
 *
 * <p>原版 {@code StringHelper#isValidPlayerName(String)} 只认 ASCII，中文名在
 * 登录握手阶段就被判非法并抛 {@code IllegalArgumentException}，
 * 连接被异常关闭（Velocity 侧表现为 login 服务器意外断开）。
 * 这里在类加载时把该方法替换成 {@link NameRules#isValid(String)}，
 * 规则是「1~16 个 Unicode 字母/数字/下划线」，与主服一致。
 */
public final class NameAgent implements Opcodes {
    private static final String TARGET_CLASS = "net/minecraft/util/StringHelper";
    private static final String TARGET_METHOD = "isValidPlayerName";
    private static final String TARGET_DESC = "(Ljava/lang/String;)Z";

    private NameAgent() {}

    public static void premain(String args, Instrumentation inst) {
        inst.addTransformer(new NameTransformer());
        System.out.println("[XiaonaNameAgent] 已加载：放宽登录名校验（支持中文ID）");
    }

    public static void agentmain(String args, Instrumentation inst) {
        premain(args, inst);
    }

    private static final class NameTransformer implements ClassFileTransformer {
        @Override
        public byte[] transform(ClassLoader loader, String className, Class<?> classBeingRedefined,
                                ProtectionDomain pd, byte[] bytes) {
            if (!TARGET_CLASS.equals(className)) return null;
            try {
                ClassReader reader = new ClassReader(bytes);
                ClassWriter writer = new ClassWriter(reader, 0);
                reader.accept(new ClassVisitor(ASM9, writer) {
                    @Override
                    public MethodVisitor visitMethod(int access, String name, String desc,
                                                     String signature, String[] exceptions) {
                        if (!TARGET_METHOD.equals(name) || !TARGET_DESC.equals(desc)) {
                            return super.visitMethod(access, name, desc, signature, exceptions);
                        }
                        MethodVisitor delegate = super.visitMethod(access, name, desc, signature, exceptions);
                        // 不挂 delegate：原方法体的指令全部丢弃，只保留下面写入的“直接返回”
                        return new MethodVisitor(ASM9) {
                            @Override
                            public void visitCode() {
                                visitVarInsn(ALOAD, 0);
                                visitMethodInsn(INVOKESTATIC,
                                        "com/xiaona/nameagent/NameRules", "isValid",
                                        "(Ljava/lang/String;)Z", false);
                                visitInsn(IRETURN);
                                visitMaxs(1, 1);
                            }

                            @Override
                            public void visitEnd() {
                                if (delegate != null) delegate.visitEnd();
                            }
                        };
                    }
                }, 0);
                System.out.println("[XiaonaNameAgent] 已改写 " + TARGET_CLASS + "#" + TARGET_METHOD);
                return writer.toByteArray();
            } catch (Throwable t) {
                System.out.println("[XiaonaNameAgent] 改写失败，保持原版行为：" + t);
                return null;
            }
        }
    }
}
