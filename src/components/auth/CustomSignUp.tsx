import React from 'react';
import { SignUpForm } from './SignUpForm';
import { AuthFlowAnimation } from './AuthFlowAnimation';
import { Logo } from "@/components/ui/Logo"

const CustomSignUp: React.FC = () => {
  return (
    // #root never scrolls (src/style.css), so this page has to. `my-auto` centers
    // the form and, unlike `justify-center`, keeps its top in reach when it is
    // taller than the window.
    <div className="bg-background text-foreground flex min-h-svh flex-col items-center gap-2 overflow-y-auto p-2 sm:gap-6 sm:p-6">
      <div className="my-auto flex w-full max-w-sm flex-col gap-2 sm:gap-6">
        <a href="/" className="flex items-center gap-2 self-center font-medium">
          <Logo className="size-6" />
          exit1.dev
        </a>
        <SignUpForm />
        <AuthFlowAnimation />
      </div>
    </div>
  );
};

export default CustomSignUp; 