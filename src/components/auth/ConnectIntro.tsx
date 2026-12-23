import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Button } from "@/components/ui/Button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/Card"
import { Logo } from "@/components/ui/Logo"

/**
 * What a signed-out visitor sees when an AI tool sent them to the consent page.
 * Most have no account yet, so neither choice is put first.
 *
 * It does not name the tool. The server gives the name to signed-in visitors
 * only, and a name taken from the address could be anyone's.
 */
const ConnectIntro: React.FC = () => {
  const { pathname } = useLocation();
  const state = { from: { pathname } };

  return (
    // #root never scrolls, so this page has to. See CustomSignUp.
    <div className="bg-background text-foreground flex min-h-svh flex-col items-center overflow-y-auto p-4 sm:p-6">
      <div className="my-auto flex w-full max-w-md flex-col gap-4 sm:gap-6">
        <div className="flex items-center gap-2 self-center font-medium">
          <Logo className="size-6" />
          exit1.dev
        </div>
        <Card>
          <CardHeader className="px-4 text-center sm:px-6">
            <CardTitle role="heading" aria-level={1} className="text-lg text-balance sm:text-xl">
              Your AI tool wants to connect to exit1
            </CardTitle>
            <CardDescription className="text-sm text-pretty">
              Create a free account or sign in to go on. You then see what the tool
              asks for, and nothing is connected until you approve it.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 px-4 sm:px-6">
            <div className="grid gap-3 sm:grid-cols-2">
              <Button asChild variant="outline" className="w-full">
                <Link to="/sign-up" state={state}>Create a free account</Link>
              </Button>
              <Button asChild variant="outline" className="w-full">
                <Link to="/login" state={state}>Sign in</Link>
              </Button>
            </div>
            <p className="text-center text-xs text-pretty text-muted-foreground">
              exit1 watches your websites and tells you when one goes down. If you did
              not start this from a tool of your own, close this page.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default ConnectIntro;
