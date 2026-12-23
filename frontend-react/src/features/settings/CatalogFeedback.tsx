import {motion} from "motion/react";

export type Feedback = {kind: "status" | "error"; message: string};
type Props = {className: string; feedback?: Feedback | null; reduceMotion: boolean};

export function CatalogFeedback({className, feedback, reduceMotion}: Props) {
  if (!feedback) return null;
  const error = feedback.kind === "error";
  return <motion.div
    className={error ? `${className} is-error` : className}
    role={error ? "alert" : "status"}
    aria-atomic="true"
    initial={{opacity: 0}}
    animate={{opacity: 1}}
    transition={{duration: reduceMotion ? 0 : 0.16}}
  >
    {feedback.message}
  </motion.div>;
}

export function countLabel(count: unknown, singular: string, plural = singular + "s") {
  return `${count || 0} ${count === 1 ? singular : plural}`;
}
