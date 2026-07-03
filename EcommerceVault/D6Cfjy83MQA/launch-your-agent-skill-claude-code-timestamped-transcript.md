---
title: "Launch Your Agent Skill for Claude Code — Transcript"
source_url: "https://www.youtube.com/watch?v=D6Cfjy83MQA"
video_id: "D6Cfjy83MQA"
duration: "15:09"
segment_count: 492
type: "youtube-transcript"
---

# Launch Your Agent Skill for Claude Code — Transcript

Source: https://www.youtube.com/watch?v=D6Cfjy83MQA

Duration: 15:09  
Segments: 492

## Timestamped Transcript

```text
0:00 Anthropic just released a free,
0:02 open-source skill for Claude Code that
0:04 will completely change the way you
0:06 automate your work and build AI agents.
0:09 This is the Launch Your Agent skill, and
0:11 it is designed to take you from idea to
0:13 a live, managed agent in just a couple
0:16 of minutes. In this video, we'll talk
0:18 about what the skill does, how it
0:20 represents the new way of writing code
0:22 with AI, and how to install it. And at
0:24 the end, we'll even demo it live on a
0:26 real use case. There's even one core
0:28 feature of this skill that makes
0:30 creating AI agents incredibly simple,
0:33 even for beginners. So, to be able to
0:35 use the Launch Your Agent skill, there
0:36 are really three basic things that you
0:38 need to understand. First is really like
0:40 what is an AI agent? And basically, you
0:42 can just think of an AI agent as an
0:44 employee. You give it a task or
0:46 something to do, it goes ahead, it
0:48 performs that task, and it comes back
0:50 with a response. There is a fundamental
0:52 difference between agents and just like
0:54 simple Claude Chat. Basically, agents
0:56 have tools, a chat is just words. So, an
0:59 agent can search the web, it can write
1:01 files, it can run code, it can call
1:03 APIs. It chooses itself which tools to
1:05 use at each step, and it just handles
1:08 everything on its own. This is
1:09 essentially how real automation works.
1:11 If you want AI to do recurring work for
1:14 you without you touching it, you need an
1:16 agent, not just a better prompt. So,
1:18 that's the first thing. The second thing
1:20 is you need to understand what a loop
1:22 is. A loop is the new way to write code
1:25 with AI, but don't take it from me. This
1:27 is Boris Cherney, he is the creator of
1:29 Claude Code, and this is how he says he
1:31 writes code now.
1:32 >> And so, for me, the way that I coded a
1:34 year ago was I wrote code with some auto
1:37 complete in IDE. At that point, I was
1:39 running maybe five, 10 quads in
1:40 parallel, and my coding was prompting
1:43 Claude to write code. Now, it's actually
1:45 leveled up, I think, again to the next
1:47 level of abstraction, where I don't
1:48 prompt Claude anymore. I have loops that
1:51 are running. They're the ones that are
1:52 prompting Claude and figuring out what
1:53 to do. My job is to write loops.
1:55 >> You worry says, "I don't prompt Claude
1:57 anymore. My job is to write loops and
2:00 basically Claude then just prompts
2:02 itself. So, this is at the core of the
2:04 launcher agent skill. You can think of a
2:07 loop as giving Claude a goal and not a
2:10 task. And this is why it gets so much
2:12 more powerful because Claude often knows
2:14 a better way to accomplish your goal
2:16 than if you were to give it some sort of
2:18 like explicit set of instructions. So,
2:20 the loop is what makes an agent
2:21 different from a chat. It's going to run
2:23 the same cycle over and over again until
2:26 the task is done. So, you're going to
2:28 give Claude a goal. Claude will think
2:30 about what to do next. It will decide
2:33 which tools it needs to actually
2:35 accomplish that goal. It's going to try
2:37 its best to do it on the first try. It's
2:39 going to check itself. So, it's going to
2:41 read its own results. And then from
2:43 there decide what to do next. Like, are
2:45 the results good enough? If they're not,
2:47 go back to step two, think about how
2:49 they could be better, repeat this
2:51 process, and then only if the results
2:53 are actually good enough and pass the
2:54 test, then it's going to present the
2:56 response back to the user. So, you can
2:58 think of it as the self-improving
3:00 feedback loop that you as the human are
3:02 no longer responsible for the results of
3:04 Claude. Like, it's responsible for its
3:06 own results. And so, basically the
3:08 launcher agent skill is designed to help
3:10 you as the human write good quality
3:12 loops. And so, really there are only
3:13 three things you need to give the loop
3:15 for it to understand. So, one is
3:17 context. Is there anything you already
3:19 know that might be helpful for the agent
3:20 to know going into this? Like, is there
3:22 any information about your personal
3:24 preferences or like a database of
3:26 information that exists? The second
3:28 thing is a goal. Like, what is it that
3:30 you are actually trying to achieve? And
3:32 then three, success. Like, what does
3:33 success look like? What is your ideal
3:36 outcome from all of this? But it gets
3:37 even better because there is a
3:39 fundamental problem with loops in
3:41 general is that you sort of have to like
3:42 type in {slash} loop into Claude and
3:44 then you have to sit there and wait for
3:46 it to run. But the launcher agent skill
3:48 will actually build what's known as a
3:49 CMA or a Claude managed agent. And so,
3:52 it basically just means that Anthropic
3:53 is going to run the loop for you. It's
3:55 going to host it in the cloud on their
3:57 servers. So, it's always on. So, you can
4:00 schedule it like as a task to run
4:02 whenever you want, and it doesn't matter
4:04 if you're at your computer, if your
4:05 computer is on, wherever you are, it is
4:07 always on in the cloud in Anthropic's
4:09 servers. What's also cool about this is
4:11 that there are no additional platform
4:13 fees. You just pay the API cost to use
4:15 the thing. And so, the old way you would
4:17 do it is you would have to build this
4:18 loop yourself. You'd have like fire up
4:20 your own server. You'd have to
4:21 troubleshoot your own errors, wire in
4:23 all the tools, and all of that. But
4:24 basically, this skill is going to allow
4:27 you to create these Claude managed
4:29 agents really effortlessly and let
4:31 Claude and Anthropic handle the
4:32 workload. The other benefit is you can
4:34 attach this thing called a memory store,
4:36 and so your agents will actually
4:38 remember things across the different
4:39 sessions or across the different runs.
4:41 So, your agent is going to read what it
4:43 learned last time, and so it's actually
4:45 going to get better every single time
4:47 the loop runs. And so, this is how the
4:49 launcher agent skill works. And the
4:50 thing highlighted in red is the biggest
4:53 unlock and what makes it super powerful
4:55 even for beginner users who have never
4:57 built agents before. So, all you have to
4:58 do is run launcher agent inside of
5:01 Claude Code. We're going to set this up
5:02 in a second, but then this part, the
5:04 skill, is going to interview you. It's
5:06 going to ask you what it should do and
5:08 what success looks like because the
5:10 agent won't know if it's done if it
5:12 doesn't understand what it means to be
5:14 successful. Next, it's going to make all
5:16 the API calls. It's going to create your
5:17 agent. It's going to spin up the cloud
5:19 environment and set the schedule that
5:21 you want. You're literally not going to
5:22 have to do any of this. So, from that
5:23 point on, basically, like you no longer
5:25 have to be inside of Claude Code. The
5:27 managed agent takes over. It's going to
5:29 run the loop. It's going to grade the
5:31 output against your success criteria,
5:33 and it's literally just going to repeat
5:35 until it passes. And so, you get the
5:37 result of this without having to write a
5:38 single line of code yourself. So, now
5:41 that you understand how awesome this
5:42 skill is, let me show you how to install
5:44 it, and let's to a basic demo. What I
5:46 love about QuadCode is everything is
5:48 just obscenely easy at this point. Like
5:50 literally, I'm just going to copy this
5:51 link to the GitHub repo. I'll leave a
5:53 link in the description where you can
5:54 access this. It's open source. It's
5:56 totally free. I'm sure they're going to
5:57 be improving this over time. Come back
5:59 into Quad and I'm just going to say,
6:01 "Install this skill globally." Just
6:04 going to paste in the link to the GitHub
6:06 repo. Quad says, "I'll look at that repo
6:08 to figure out how it's meant to be
6:09 installed, then install it globally."
6:11 So, this just took a couple seconds and
6:13 it installed the launch your agent skill
6:15 and a surprise bonus skill, which is the
6:17 wrap up skill. So, we can open this up
6:19 inside of GitHub and come into wrap up
6:21 to understand what this skill actually
6:23 does. It basically just closes out the
6:25 project and it's kind of just a nice way
6:26 for you to wrap things up. Okay, one is
6:28 going to congratulate the user, which I
6:30 think is funny. Two, it's actually going
6:32 to create an overview page of everything
6:34 that you built. And then actually, the
6:35 thing that I think is the most impactful
6:37 is this here's what's next piece. So,
6:39 it's actually going to pick one to two
6:41 upgrades that you can make to upgrade
6:43 your agent and it's going to tell you
6:44 about them. So, everything is now
6:45 registered and ready to go. There is
6:47 just one thing to note, they are going
6:48 to need an Anthropic API key from your
6:50 own account. So, in order to get access
6:52 to the new skill inside of the desktop
6:54 app, you need to restart it. So, I'm
6:55 just going to quit and open this back
6:57 up. Okay, so I'm back. If I type in
6:59 {slash} and then type in {launch}, you
7:01 can see now we have the launch your
7:03 agent skill all ready to go. So, let's
7:06 test it out and see how awesome it is.
7:07 I'm not going to give it anything else.
7:09 I'm just going to run the skill because
7:10 the skill is supposed to interview me to
7:12 figure out what type of agent I want to
7:13 build today. So, I thought it'd be fun
7:15 just to try this on a simple use case.
7:17 So, this is pretty cool. It says,
7:19 "Welcome. Here's what we're going to do
7:20 together. Figure out what you want an
7:21 agent to do, get a first version live on
7:23 your own Anthropic account today, and
7:25 then grade it against your own
7:27 definition of good, and improve it from
7:30 there. And if it's the kind of thing
7:31 that should run on a clock, we'll put it
7:32 on a schedule so it works without you.
7:34 Pretty cool." So, here are a few
7:36 examples of what a managed agent can be
7:38 just to set the range. I really like
7:40 this cuz this actually personalized
7:42 these for me based off of past
7:44 conversations I've had with Claude. So,
7:46 one is like a recurring digest or scan.
7:48 This could run every morning, sweeps
7:49 your sources, file some sort of report.
7:51 I definitely already do a lot of AI news
7:53 and competitor work and it says this
7:55 shape fits you well. Or I could set this
7:56 up to be a data analyst, like hand it a
7:58 CSV or an export and get back a
8:01 narrative report with charts or what's
8:03 changed or anything interesting that
8:04 stands out. So, for someone like me who
8:06 creates content, maybe having a look at
8:07 my YouTube analytics and make new
8:09 suggestions. I wanted to try to keep
8:11 this simple today, maybe not using a
8:12 whole bunch of other API keys. I think
8:14 option number one, the daily news digest
8:16 is helpful, maybe looking at Reddit or
8:18 the news for interesting topics or
8:20 trending news in my niche, coming up
8:22 with some sort of LinkedIn post or a
8:24 hook angle or something that might be
8:25 relevant to my audience. Does this make
8:27 sense? So, one thing I like to do
8:29 sometimes is all like I will ask Claude
8:31 like if this makes sense or I will tell
8:33 it to ask me any other questions it
8:35 might have because maybe I have some
8:36 blind spots and I'm not able to
8:38 articulate my idea very well, but Claude
8:40 can actually help me figure things out.
8:42 So, cool. This is asking me to give it
8:43 more information like it is interviewing
8:45 me so we can create the best possible
8:47 agent. So, a scheduled sweep that reads
8:49 your sources and hands you something you
8:50 can actually post, which is great. Tell
8:52 me more in your own words, what would a
8:54 great first version actually hand you
8:56 each morning? But it didn't just leave
8:58 this question like vague and open-ended.
9:00 It got way more specific. So, like
9:02 what's the deliverable? Like when I open
9:03 it, what do I want to see? Do I want to
9:05 see a few raw trending stories with a
9:07 link? Do I want to see fully drafted
9:09 LinkedIn post ready to paste or
9:11 somewhere in between? Then it asked me
9:12 about my niche or audience. It knows I'm
9:14 into AI, knows I like building with
9:16 Claude. Is that the lens that I want to
9:17 focus it through or should it be
9:19 something else? And then what sources to
9:21 use? Like Reddit, are there any
9:22 particular subreddits I should use? X,
9:24 competitor YouTube, what do you actually
9:26 check each morning that this should
9:27 replace? So, is there anything in your
9:29 life that you are doing manually every
9:31 single day or once a week that Claude
9:33 could take off your plate? For the the I
9:35 think I'd like to see a combination, a
9:37 story with a link, a hook angle, and
9:39 then yeah, why it matters to my audience
9:40 I think is really impactful. And
9:42 basically what they might get out of
9:43 consuming that content. For my niche or
9:45 audience, you understand this niche
9:46 pretty well. Sources, let's start just
9:48 with the Claude or Claude Code or
9:50 Anthropic subreddits. Cool, so here's
9:52 what it has for me so far, and then it
9:54 says it has three more quick questions
9:55 for me to answer before it builds this
9:57 out. And so why I love this interview
9:59 process is because you can spend 10
10:01 minutes of time now to get this part
10:02 right, and it's going to save you hours
10:04 of work later. So this lets me know that
10:06 it basically understands the goal, but
10:08 now it's asking me to more clearly
10:09 define the outcome. So what does success
10:12 look like? So it actually drafted this
10:13 outcome rubric for me. So does the
10:16 digest pass the test if exactly five
10:18 items, each with a real Reddit post and
10:19 working link, each item has a distinct
10:21 hook angle in your voice, each item has
10:23 a why it matters to your audience part
10:25 built in, items are genuinely recent and
10:28 trending, this is super important, you
10:29 don't want to be old news, there are no
10:31 duplicate stories, and the output is a
10:33 clean scannable markdown file. This is
10:35 awesome. So it's asked me, does this
10:36 look right? Do I want to tighten
10:38 anything about the voice? Or do I want
10:39 to drop the trending check? But no, this
10:41 looks right to me. Do you have a past
10:42 example of a digest you'd call great?
10:44 I'm going to say no. Use today's first
10:46 run as a baseline. Because again, the
10:48 whole idea is that this just improves
10:49 over time the more it runs. And
10:51 basically what time zone am I in? I'm on
10:53 the West Coast in California. So right
10:55 now it's just checking to see if I have
10:56 an Anthropic API key already set up. I
10:59 know I do, so it's going to find it. But
11:01 if you don't have that set up, it's
11:02 super easy, just come over to
11:04 platform.claude.com
11:05 and sign in with your account. From
11:07 there you can just click on the left
11:08 into API keys, click create a key, and
11:11 you can just name this, you know, like
11:12 my agent or whatever. Click add, it's
11:14 going to come up with an API key. I'm
11:15 going to delete this, so don't worry
11:17 about it. And then all you have to do is
11:18 copy this, go back into Claude Code and
11:20 say, "Hey, here's my API key." Claude
11:22 just came back said everything I need is
11:23 in hand. Here's the whole thing as a
11:25 plan, which is pretty cool. It gives me
11:27 the agent in the CMA shape. We are
11:29 setting up a daily AI digest using Opus
11:31 4.8. If you want to change the model,
11:33 you can tell it to do so. This is the
11:35 environment it's in, any tools that it
11:37 needs, like the desired outcome, the
11:38 final deliverable, the schedule that it
11:40 should run on, and basically anything we
11:42 need to evaluate this, but we haven't
11:44 done this yet cuz it hasn't run. This is
11:45 what's not included in version zero,
11:47 which we're setting up right now, but
11:49 you can see it's already making a game
11:50 plan for how to improve this in the
11:51 future. So, does this plan look right?
11:53 I'm actually going to say swap this to
11:55 Sonnet because I don't think we need
11:56 Opus for this, but otherwise we are good
11:57 to go. So, this is awesome. Claude just
12:00 went ahead and built everything for me.
12:02 You can actually watch this live as it
12:04 fires for the first time. You can see it
12:06 actually built this managed agent for me
12:08 inside of that same site,
12:09 platform.claude.com.
12:11 This is the system prompt that it built.
12:12 If you go into sessions, these are the
12:14 sessions. You can check as it goes on.
12:16 This is the first session right now.
12:18 These are all the calls that it's
12:19 making. It's going to fix itself. You
12:21 can see we encountered some errors, but
12:23 we know Claude's going to fix it. The
12:24 other thing it did is it built this nice
12:26 little overview dashboard. So, if you've
12:28 been building like AIOS or agentic
12:31 operating systems or whatever, this is a
12:33 nice way to just check in on your agent.
12:35 So, you can see this agent is launched
12:37 and deployed. It's fully running. This
12:38 is an HTML file that lives on your
12:40 machine. So, you can also just open this
12:42 up in your browser. You can check on the
12:44 outcomes or any of the next directions.
12:46 And what's cool is that this will update
12:47 over time as you make improvements. You
12:49 can also see that we still have one
12:51 running task. And this is basically just
12:52 watching the loop and waiting for it to
12:54 finish. And so, I really do recommend if
12:56 you want to learn Claude code, like come
12:58 into these things that might seem
12:59 confusing at first and just read what
13:01 it's saying and you can get a good
13:02 understanding of what it's doing. We can
13:04 see like, I found two Reddit posts. I
13:06 now have enough information to write the
13:08 digest. Okay, the digest is written and
13:10 it's saved here, right? Now we can see
13:12 that all it's doing is it's actually
13:13 just grading its own work. And so, just
13:15 by reading the response from Claude, you
13:17 can actually learn a lot about how these
13:19 systems work. So, this is the moment of
13:21 truth where we talk about the good, the
13:22 bad, and the ugly. So, this is the
13:24 digest that the system produced. We can
13:26 see it has five different articles, the
13:28 story, a link, the hook angle, why this
13:30 matters to my audience, etc., etc. That
13:33 being said, transparently, we hit a
13:34 couple of issues that honestly probably
13:36 had to do a little bit with user error
13:38 and a little bit with Claude not digging
13:39 deeper before building. The main issue
13:41 that we hit was in this Claude managed
13:43 environment, it wasn't able to actually
13:45 access Reddit directly. And so this
13:48 thing took 28 minutes to run, mostly
13:50 because it kept getting errors when
13:52 trying to access Reddit. So it actually
13:53 was able to search the web and find a
13:55 lot of really great relevant articles,
13:57 but because it wasn't able to pull in
13:59 the Reddit link directly, the system
14:00 failed. Because if we come down here, we
14:02 can see that one of the requirements was
14:04 that each post links to a real Reddit
14:06 post. And so because we weren't able to
14:08 pull those in, the system failed. And so
14:10 I did spend a lot of tokens on this. You
14:12 can see I spent like 27 million tokens.
14:15 It was like $12 just to run this. And
14:17 again, like this actually really could
14:18 have been avoided had we known going
14:20 into it that we would have run into
14:21 these issues with Reddit. So maybe
14:23 before creating the managed agent,
14:24 having the system actually check the
14:26 individual pieces just to make sure that
14:28 the theories are good behind the build
14:30 before actually setting it up on the
14:32 cloud. What's good about the system is
14:34 that we have the core foundation in
14:35 place. And this was sort of the whole
14:37 point of running these managed agents in
14:39 loop mode is that they are
14:40 self-improving with every run. And with
14:42 each run, we learn something new about
14:44 how we can make an upgrade. And so now
14:45 it's just asking me like, how do I want
14:47 to fix the Reddit sourcing issue? Can I
14:50 just use web search only and this will
14:51 run in like two or three minutes as
14:53 opposed to 30 minutes with a better
14:54 response. And so just in setting this up
14:56 for the first time today, I personally
14:58 learned a lot of good lessons. If you
14:59 want to continue learning Claude code,
15:01 just check the link in the description.
15:02 If you want to see how I built my own
15:04 agentic OS, check out this video right
15:06 here. I'll see you over there.
```

## See Also

- [[launch-your-agent-skill-claude-code-clean-transcript]]
- [[launch-your-agent-skill-claude-code-notes]]
